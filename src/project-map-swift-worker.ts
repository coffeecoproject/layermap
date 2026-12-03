import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { childEnvironment, stopProcessTree } from "./platform";
import { type MapParserTrace, mapWorkerFailure } from "./project-map-failure";
import {
  extractSwift,
  findSwiftReferences,
  type SwiftAstNode,
  type SwiftExtractInput,
} from "./project-map-swift-extract";
import {
  type SwiftTarget,
  swiftBuildOrder,
  swiftConventionTargets,
  swiftManifestTargets,
  swiftTargetMembership,
} from "./project-map-swift-package";

// Maps one Swift package with the toolchain's compiler. Sources arrive in the request and are
// written to a private temporary directory; the manifest is parsed, never run. Each target is
// type-checked as SwiftPM compiles it: modules of the package it imports are built first, and
// modules from outside it (dependencies, which are not fetched) are empty stand-ins, so code
// using them still type-checks as far as it can. The compiler's AST dump of each file gives the
// declarations and what each reference resolved to. This worker's process group owns the
// compiler processes.
const stopOwnedGroup = () => stopProcessTree(process.pid, "SIGKILL");
process.once("disconnect", stopOwnedGroup);
process.once("SIGTERM", stopOwnedGroup);
process.once("beforeExit", () => process.off("disconnect", stopOwnedGroup));

type SwiftWorkerMessage = {
  /** swiftc */
  compilerPath: string;
  operation: "BUILD" | "REFERENCES";
  files: Record<string, string>;
  configPath?: string;
  sdkPath?: string;
  triple: string;
  targets?: { path: string; offset: number }[];
};

/** A module compiled from the package's files: a target, or the files in none. */
type Unit = { module: string; files: string[]; script: boolean };

const MANIFEST = /(?:^|\/)Package(?:@swift-[\d.]+)?\.swift$/u;
// Modules every Swift file imports implicitly, or that only the compiler provides.
const IMPLICIT = new Set(["Swift", "_Concurrency", "_StringProcessing", "SwiftShims", "Builtin"]);
const BATCH = 32;
const PARALLEL = Math.max(1, Math.min(4, os.availableParallelism() - 1));
const STDERR_LIMIT = 4 * 1024 * 1024;

type Ran = { code: number | null; stdout: Buffer; stderr: string };

function run(command: string, args: readonly string[], cwd: string): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: childEnvironment({
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        LANG: "C",
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
      }),
    });
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < STDERR_LIMIT) stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout: Buffer.concat(stdout), stderr }));
  });
}

async function inParallel<T>(items: readonly T[], work: (item: T) => Promise<void>) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await work(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, lane));
}

// The words of a command line as the driver prints it (-###): POSIX shell quoting.
function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (let index = 0; index < line.length; index++) {
    const c = line[index] as string;
    if (c === "'") {
      const close = line.indexOf("'", index + 1);
      word = (word ?? "") + line.slice(index + 1, close < 0 ? line.length : close);
      index = close < 0 ? line.length : close;
    } else if (c === '"') {
      let value = "";
      for (index++; index < line.length && line[index] !== '"'; index++) {
        if (line[index] === "\\" && index + 1 < line.length) index++;
        value += line[index];
      }
      word = (word ?? "") + value;
    } else if (c === "\\" && index + 1 < line.length) {
      word = (word ?? "") + line[++index];
    } else if (c === " " || c === "\t") {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? "") + c;
  }
  if (word !== undefined) words.push(word);
  return words;
}

/**
 * The compiler (swift-frontend) and the options the driver gives it for this machine's target
 * and SDK, without the inputs, outputs and module name of the job it printed.
 */
async function frontendOptions(
  message: SwiftWorkerMessage,
  work: string,
): Promise<{ frontend: string; options: string[] }> {
  const probe = path.join(work, "probe.swift");
  await writeFile(probe, "");
  const ran = await run(
    message.compilerPath,
    [
      "-###",
      "-dump-ast",
      "-module-name",
      "LayerMapProbe",
      "-target",
      message.triple,
      ...(message.sdkPath ? ["-sdk", message.sdkPath] : []),
      probe,
    ],
    work,
  );
  const line = `${ran.stdout.toString("utf8")}\n${ran.stderr}`
    .split("\n")
    .find((value) => value.includes(" -frontend "));
  const [frontend, ...words] = line ? shellWords(line.trim()) : [];
  if (!frontend) throw new Error("PROJECT_MAP_ANALYSIS_FAILED");
  const options: string[] = [];
  const dropWithValue = new Set(["-primary-file", "-module-name", "-o"]);
  for (let index = 0; index < words.length; index++) {
    const word = words[index] as string;
    if (dropWithValue.has(word)) index++;
    else if (word !== "-frontend" && word !== "-dump-ast" && word !== probe) options.push(word);
  }
  // XCTest and Swift Testing come with the platform rather than its SDK.
  const sdk = options[options.indexOf("-sdk") + 1];
  const platform = sdk ? /^(.*\.platform)\/Developer\/SDKs\//u.exec(sdk)?.[1] : undefined;
  if (platform) {
    const frameworks = path.join(platform, "Developer/Library/Frameworks");
    const libraries = path.join(platform, "Developer/usr/lib");
    if (existsSync(frameworks)) options.push("-F", frameworks);
    if (existsSync(libraries)) options.push("-I", libraries);
  }
  // Swift Testing's macros (@Test, #expect), which the toolchain keeps apart as SwiftPM finds them.
  const testing = path.join(path.dirname(path.dirname(frontend)), "lib/swift/host/plugins/testing");
  if (existsSync(testing)) options.push("-plugin-path", testing);
  // A failed compiler assertion (one fails on some synthesized code) is reported, and the job goes
  // on rather than losing the file.
  options.push("-Xllvm", "-assert-continue");
  return { frontend, options };
}

class SwiftCompile {
  readonly sources: string;
  readonly stubs: string;
  readonly modules: string;
  readonly outputs: string;
  /** Each file's AST dump. */
  readonly dumps = new Map<string, string>();
  readonly errors = new Set<string>();
  readonly stubbed = new Set<string>();
  units: Unit[] = [];
  excluded: readonly string[] = [];

  constructor(
    readonly message: SwiftWorkerMessage,
    readonly work: string,
    readonly frontend: string,
    readonly options: readonly string[],
  ) {
    this.sources = path.join(work, "src");
    this.stubs = path.join(work, "stubs");
    this.modules = path.join(work, "modules");
    this.outputs = path.join(work, "out");
  }

  source(file: string) {
    return path.join(this.sources, file);
  }

  // A frontend job, its arguments in a response file: a target may have thousands of files.
  async job(name: string, args: readonly string[]): Promise<Ran> {
    const file = path.join(this.work, `${name}.rsp`);
    const quoted = ["-frontend", ...args].map((arg) => `"${arg.replace(/(["\\])/gu, "\\$1")}"`);
    await writeFile(file, quoted.join("\n"));
    return run(this.frontend, [`@${file}`], this.work);
  }

  async write() {
    for (const [file, text] of Object.entries(this.message.files)) {
      const target = this.source(file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text);
    }
    await Promise.all([this.stubs, this.modules, this.outputs].map((dir) => mkdir(dir)));
  }

  /** The targets the manifest declares, or SwiftPM's directories, and the files of each. */
  async plan() {
    const { files, configPath } = this.message;
    const paths = Object.keys(files)
      .filter((file) => file.endsWith(".swift") && !MANIFEST.test(file))
      .sort();
    let targets: SwiftTarget[] = [];
    const root = configPath ? path.posix.dirname(configPath).replace(/^\.$/u, "") : "";
    if (configPath) {
      const parsed = await run(
        this.frontend,
        ["-frontend", "-dump-parse", "-dump-ast-format", "json", this.source(configPath)],
        this.work,
      );
      try {
        targets = swiftManifestTargets(JSON.parse(parsed.stdout.toString("utf8"))) ?? [];
      } catch {
        targets = [];
      }
      if (!targets.length) targets = swiftConventionTargets(paths, root);
    }
    const membership = swiftTargetMembership(targets, paths, root);
    const taken = new Set(targets.map((target) => target.module));
    this.units = [...membership.files].map(([target, members]) => ({
      module: target.module,
      files: [...members],
      script: members.some((file) => path.posix.basename(file) === "main.swift"),
    }));
    if (membership.outside.length) {
      let module = "Main";
      while (taken.has(module)) module = `${module}_`;
      this.units.push({
        module,
        files: [...membership.outside],
        script: membership.outside.some((file) => path.posix.basename(file) === "main.swift"),
      });
    }
    this.excluded = membership.excluded;
  }

  private unitOptions(unit: Unit) {
    return [
      ...this.options,
      "-module-name",
      unit.module,
      ...(unit.script ? [] : ["-parse-as-library"]),
      "-I",
      this.stubs,
      "-I",
      this.modules,
    ];
  }

  /** The modules each unit imports, with #if conditions evaluated for the target. */
  async imports(): Promise<Map<Unit, string[]>> {
    const found = new Map<Unit, string[]>();
    await inParallel(this.units, async (unit) => {
      const list = path.join(this.work, `imports-${unit.module}.txt`);
      await this.job(`imports-${unit.module}`, [
        "-emit-imported-modules",
        ...this.options,
        "-module-name",
        unit.module,
        ...unit.files.map((file) => this.source(file)),
        "-o",
        list,
      ]);
      const text = existsSync(list) ? await readFile(list, "utf8") : "";
      found.set(
        unit,
        text
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line && !IMPLICIT.has(line)),
      );
    });
    return found;
  }

  /**
   * Stand-ins for the modules from outside the package that the toolchain cannot load: without
   * one, the compiler stops importing a file's modules at the first it cannot find.
   */
  async standIns(imported: ReadonlySet<string>) {
    const probes = path.join(this.work, "probes");
    await mkdir(probes);
    const empty = path.join(this.work, "empty.swift");
    await writeFile(empty, "");
    await inParallel([...imported].sort(), async (module) => {
      const probe = path.join(probes, `${module}.swift`);
      await writeFile(probe, `import ${module}\n`);
      const checked = await this.job(`probe-${module}`, [
        "-typecheck",
        ...this.options,
        "-module-name",
        "LayerMapProbe",
        probe,
      ]);
      if (checked.code === 0 && !/\berror:/u.test(checked.stderr)) return;
      this.stubbed.add(module);
      await this.job(`stub-${module}`, [
        "-emit-module",
        ...this.options,
        "-module-name",
        module,
        "-parse-as-library",
        empty,
        "-o",
        path.join(this.stubs, `${module}.swiftmodule`),
      ]);
    });
  }

  /** The package's modules other units import, built in dependency order, errors and all. */
  async dependencies(imports: ReadonlyMap<Unit, readonly string[]>) {
    const needed = new Set([...imports.values()].flat());
    const order = swiftBuildOrder(this.units, (unit) => imports.get(unit) ?? []);
    for (const unit of order) {
      if (!needed.has(unit.module)) continue;
      await this.job(`module-${unit.module}`, [
        "-emit-module",
        ...this.unitOptions(unit),
        "-experimental-allow-module-with-compiler-errors",
        "-experimental-skip-non-inlinable-function-bodies",
        "-enable-testing",
        ...unit.files.map((file) => this.source(file)),
        "-o",
        path.join(this.modules, `${unit.module}.swiftmodule`),
      ]);
    }
  }

  /** Each file's AST, in batches of primary files that see the rest of their module. */
  async dump() {
    const batches: { unit: Unit; primaries: string[] }[] = [];
    for (const unit of this.units)
      for (let index = 0; index < unit.files.length; index += BATCH)
        batches.push({ unit, primaries: unit.files.slice(index, index + BATCH) });
    let count = 0;
    const dumpBatch = async (unit: Unit, primaries: readonly string[]) => {
      const batch = count++;
      const chosen = new Set(primaries);
      const outputs = primaries.map((_, index) =>
        path.join(this.outputs, `${batch}-${index}.json`),
      );
      const ran = await this.job(`dump-${batch}`, [
        "-dump-ast",
        "-dump-ast-format",
        "json",
        ...this.unitOptions(unit),
        // The package's own modules were built with errors: reading one without this crashes.
        "-experimental-allow-module-with-compiler-errors",
        ...unit.files.flatMap((file) =>
          chosen.has(file) ? ["-primary-file", this.source(file)] : [this.source(file)],
        ),
        ...outputs.flatMap((output) => ["-o", output]),
      ]);
      for (const line of ran.stderr.split("\n"))
        if (/^[^\s].*:\d+:\d+: error: /u.test(line)) this.errors.add(line);
      const missing: string[] = [];
      primaries.forEach((file, index) => {
        const output = outputs[index] as string;
        if (existsSync(output)) this.dumps.set(file, output);
        else missing.push(file);
      });
      return missing;
    };
    await inParallel(batches, async ({ unit, primaries }) => {
      const missing = await dumpBatch(unit, primaries);
      // A compiler crash on one file loses its batch: the others are dumped one at a time.
      if (primaries.length > 1) for (const file of missing) await dumpBatch(unit, [file]);
    });
  }

  extractInput(): SwiftExtractInput {
    const moduleOf = new Map<string, string>();
    const modules = new Map<string, string>();
    for (const unit of this.units) {
      for (const file of unit.files) moduleOf.set(file, unit.module);
      // An import of a module points to its file nearest its directory's root.
      const [first] = [...unit.files].sort(
        (left, right) =>
          left.split("/").length - right.split("/").length || (left < right ? -1 : 1),
      );
      if (first) modules.set(unit.module, first);
    }
    const all = [...moduleOf.keys(), ...this.excluded].sort();
    return {
      files: all.map((file) => ({
        path: file,
        module: moduleOf.get(file) ?? "",
        text: Buffer.from(this.message.files[file] ?? "", "utf8"),
      })),
      ast: (file) => {
        const output = this.dumps.get(file);
        if (!output) return undefined;
        try {
          return JSON.parse(readFileSync(output, "utf8")) as SwiftAstNode;
        } catch {
          return undefined;
        }
      },
      modules,
      unloaded: this.stubbed,
      excluded: this.excluded,
      typeErrors: this.errors.size,
    };
  }
}

process.once("message", async (message: SwiftWorkerMessage) => {
  const trace: MapParserTrace = { phase: "OPEN_PROJECT" };
  let work: string | undefined;
  try {
    for (const file of Object.keys(message.files))
      if (path.isAbsolute(file) || file.split("/").includes(".."))
        throw new Error("PROJECT_MAP_PROTOCOL_INVALID");
    work = await mkdtemp(path.join(os.tmpdir(), "layermap-swift-"));
    const { frontend, options } = await frontendOptions(message, work);
    const compile = new SwiftCompile(message, work, frontend, options);
    trace.phase = "SOURCE_FILES";
    await compile.write();
    await compile.plan();
    trace.phase = "SOURCE_AST";
    const imports = await compile.imports();
    const local = new Set(compile.units.map((unit) => unit.module));
    await compile.standIns(
      new Set([...imports.values()].flat().filter((module) => !local.has(module))),
    );
    await compile.dependencies(
      new Map([...imports].map(([unit, list]) => [unit, list.filter((m) => local.has(m))])),
    );
    await compile.dump();
    if (message.operation === "REFERENCES") {
      if (!message.targets) throw new Error("PROJECT_MAP_PROTOCOL_INVALID");
      trace.phase = "REFERENCES";
      process.send?.({ result: findSwiftReferences(compile.extractInput(), message.targets) });
    } else {
      trace.phase = "TRAVERSAL";
      process.send?.({ result: extractSwift(compile.extractInput()) });
    }
  } catch (error) {
    process.send?.(mapWorkerFailure(error, trace, import.meta.url));
    process.exitCode = 1;
  } finally {
    if (work) await rm(work, { recursive: true, force: true });
    process.channel?.unref();
  }
});
