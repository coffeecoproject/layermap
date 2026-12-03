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
import {
  type SwiftSdk,
  XCODE_PROJECT,
  type XcodeSdk,
  type XcodeTarget,
  xcodeCompilation,
  xcodeOwners,
  xcodeProject,
} from "./project-map-swift-xcode";

// Maps one Swift package or Xcode project with the toolchain's compiler. Sources arrive in the
// request and are written to a private temporary directory; the manifest is parsed, never run.
// Each target is type-checked as SwiftPM or Xcode compiles it, for its platform: modules of the
// package or project it imports are built first, for its platform's SDK (as Xcode builds a target
// for the platform of each target depending on it), and modules from outside it (dependencies,
// which are not fetched) are empty stand-ins, so code using them still type-checks as far as it
// can.
// The compiler's AST dump of each file gives the declarations and what each reference resolved
// to. This worker's process group owns the compiler processes.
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
  /** This machine's target and SDK. */
  sdkPath?: string;
  triple: string;
  /** The SDKs of Apple's platforms, by name, that Xcode targets are compiled with. */
  sdks?: Record<string, SwiftSdk>;
  targets?: { path: string; offset: number }[];
};

/**
 * A target triple and SDK units are compiled for: the options the driver gives them, the
 * stand-ins built for it, and the modules built with its SDK, which every triple compiled with
 * that SDK sees: a test target may deploy to a later OS version than the app it tests.
 */
type Platform = {
  /** The Apple SDK an Xcode target compiles with; undefined for this machine's. */
  sdk: XcodeSdk | undefined;
  options: string[];
  stubs: string;
  modules: string;
  /** The modules from outside that stand-ins were built for. */
  stubbed: Set<string>;
};

/**
 * A module compiled from the package's or project's files: a target, or the files in none. It
 * compiles all its files; those it owns are mapped in it, the others in another target.
 */
type Unit = {
  /** Its module's name in code. */
  name: string;
  /**
   * The name it is compiled to: its own, or one of its own where a target before it has its name
   * (Xcode builds those apart, for different platforms or in different schemes), so that what each
   * declares has USRs of its own. Its code, and code importing it, call it by its name.
   */
  module: string;
  files: string[];
  owned: ReadonlySet<string>;
  script: boolean;
  platform: Platform;
  /** The Xcode target it compiles, which is built for other platforms too. */
  target: XcodeTarget | undefined;
  /** The conditions its #if directives find set. */
  conditions: readonly string[];
};

/**
 * A unit compiled for a platform: its own, or that of code compiled with another SDK that imports
 * it, as Xcode builds a target for the platform of each target depending on it (a module built
 * with one SDK does not load with another).
 */
type Build = {
  unit: Unit;
  platform: Platform;
  /** The modules its code imports, by the names it writes, with #if conditions evaluated. */
  imports: string[];
  /** The builds of the package's or project's units it imports. */
  dependencies: Build[];
};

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
  compilerPath: string,
  triple: string,
  sdkPath: string | undefined,
  work: string,
): Promise<{ frontend: string; options: string[] }> {
  const probe = path.join(work, "probe.swift");
  await writeFile(probe, "");
  const ran = await run(
    compilerPath,
    [
      "-###",
      "-dump-ast",
      "-module-name",
      "LayerMapProbe",
      "-target",
      triple,
      ...(sdkPath ? ["-sdk", sdkPath] : []),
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
  readonly outputs: string;
  /** Each file's AST dump, in the unit that owns it. */
  readonly dumps = new Map<string, string>();
  /** A file's AST dumps in the other units that compile it. */
  readonly aliases = new Map<string, string[]>();
  readonly errors = new Set<string>();
  readonly platforms = new Map<string, Platform>();
  /** The directory of the modules built with each SDK. */
  readonly modules = new Map<string, string>();
  /** The units of each module name. */
  readonly named = new Map<string, Unit[]>();
  frontend = "";
  units: Unit[] = [];
  private jobs = 0;
  excluded: readonly string[] = [];

  constructor(
    readonly message: SwiftWorkerMessage,
    readonly work: string,
  ) {
    this.sources = path.join(work, "src");
    this.outputs = path.join(work, "out");
  }

  /** The platform of a target triple and SDK, its options asked of the driver once. */
  async platform(triple: string, sdkPath: string | undefined, sdk?: XcodeSdk): Promise<Platform> {
    const key = `${triple}\n${sdkPath ?? ""}`;
    const known = this.platforms.get(key);
    if (known) return known;
    const directory = path.join(this.work, `platform-${this.platforms.size}`);
    await mkdir(directory);
    const { frontend, options } = await frontendOptions(
      this.message.compilerPath,
      triple,
      sdkPath,
      directory,
    );
    this.frontend ||= frontend;
    let modules = this.modules.get(sdkPath ?? "");
    if (!modules) {
      modules = path.join(this.work, `modules-${this.modules.size}`);
      await mkdir(modules);
      this.modules.set(sdkPath ?? "", modules);
    }
    const platform: Platform = {
      sdk,
      options,
      stubs: path.join(directory, "stubs"),
      modules,
      stubbed: new Set(),
    };
    await mkdir(platform.stubs);
    this.platforms.set(key, platform);
    return platform;
  }

  /** This machine's platform, which packages and files in neither are compiled for. */
  host() {
    return this.platform(this.message.triple, this.message.sdkPath);
  }

  /**
   * An Xcode target's platform for an SDK: its own, or that of code importing it. A platform
   * without an SDK here is compiled for this machine.
   */
  xcodePlatform(target: XcodeTarget | undefined, sdk: XcodeSdk | undefined) {
    const compiled = target
      ? xcodeCompilation(target, this.message.triple, this.message.sdks, sdk)
      : undefined;
    return compiled && sdk ? this.platform(compiled.triple, compiled.sdkPath, sdk) : this.host();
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
    await mkdir(this.outputs);
  }

  /**
   * The targets the manifest declares, or SwiftPM's directories, or the Xcode project's, and the
   * files of each.
   */
  async plan() {
    const { files, configPath } = this.message;
    const paths = Object.keys(files)
      .filter((file) => file.endsWith(".swift") && !MANIFEST.test(file))
      .sort();
    const script = (members: readonly string[]) =>
      members.some((file) => path.posix.basename(file) === "main.swift");
    if (configPath && XCODE_PROJECT.test(configPath)) {
      const targets = xcodeProject(files[configPath] ?? "", configPath, paths)?.targets ?? [];
      const owners = xcodeOwners(targets);
      const declared = new Set(targets.map((target) => target.module));
      const compiled = new Set<string>();
      const taken = (module: string, name: string) =>
        compiled.has(module) || (module !== name && declared.has(module));
      for (const target of targets) {
        if (!target.files.length) continue;
        let module = target.module;
        for (let index = 2; taken(module, target.module); index++)
          module = `${target.module}_${index}`;
        compiled.add(module);
        this.units.push({
          name: target.module,
          module,
          files: [...target.files],
          owned: new Set(target.files.filter((file) => owners.get(file) === target)),
          script: script(target.files),
          target,
          conditions: target.conditions,
          platform: await this.xcodePlatform(target, target.sdk),
        });
      }
      this.excluded = paths.filter((file) => !owners.has(file));
      return;
    }
    const host = await this.host();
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
      name: target.module,
      module: target.module,
      files: [...members],
      owned: new Set(members),
      script: script(members),
      platform: host,
      target: undefined,
      conditions: [],
    }));
    if (membership.outside.length) {
      let module = "Main";
      while (taken.has(module)) module = `${module}_`;
      this.units.push({
        name: module,
        module,
        files: [...membership.outside],
        owned: new Set(membership.outside),
        script: script(membership.outside),
        platform: host,
        target: undefined,
        conditions: [],
      });
    }
    this.excluded = membership.excluded;
  }

  private options({ unit, platform, dependencies }: Build) {
    // A module compiled to a name of its own is called by its name: in its own code, and in code
    // importing it.
    const renamed = [unit, ...dependencies.map((dependency) => dependency.unit)].filter(
      (each) => each.module !== each.name,
    );
    return [
      ...platform.options,
      ...unit.conditions.flatMap((condition) => ["-D", condition]),
      "-module-name",
      unit.module,
      ...renamed.flatMap((each) => ["-module-alias", `${each.name}=${each.module}`]),
      ...(unit.script ? [] : ["-parse-as-library"]),
      "-I",
      platform.stubs,
      "-I",
      platform.modules,
    ];
  }

  /** The modules a build's code imports, with #if conditions evaluated for its platform. */
  private async imports({ unit, platform }: Build): Promise<string[]> {
    const index = this.jobs++;
    const list = path.join(this.work, `imports-${index}.txt`);
    await this.job(`imports-${index}`, [
      "-emit-imported-modules",
      ...platform.options,
      ...unit.conditions.flatMap((condition) => ["-D", condition]),
      "-module-name",
      unit.module,
      ...unit.files.map((file) => this.source(file)),
      "-o",
      list,
    ]);
    const text = existsSync(list) ? await readFile(list, "utf8") : "";
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !IMPLICIT.has(line));
  }

  /**
   * The unit an import of a module names in code compiled with a platform's SDK: of the units of
   * that name, the one compiled with that SDK, or else the first.
   */
  private provider(name: string, platform: Platform): Unit | undefined {
    const named = this.named.get(name) ?? [];
    return named.find((unit) => unit.platform.modules === platform.modules) ?? named[0];
  }

  /**
   * Each unit built for its platform, and for each other SDK whose code imports it, with what each
   * build imports.
   */
  async builds(): Promise<Build[]> {
    for (const unit of this.units) {
      const named = this.named.get(unit.name);
      if (named) named.push(unit);
      else this.named.set(unit.name, [unit]);
    }
    const builds = new Map<string, Build>();
    const add = (unit: Unit, platform: Platform) => {
      const build: Build = { unit, platform, imports: [], dependencies: [] };
      builds.set(`${unit.module}\n${platform.modules}`, build);
      return build;
    };
    let round = this.units.map((unit) => add(unit, unit.platform));
    while (round.length) {
      await inParallel(round, async (build) => {
        build.imports = await this.imports(build);
      });
      const added: Build[] = [];
      for (const build of round)
        for (const name of build.imports) {
          const unit = this.provider(name, build.platform);
          if (!unit || unit === build.unit) continue;
          const platform =
            unit.platform.modules === build.platform.modules
              ? unit.platform
              : await this.xcodePlatform(unit.target, build.platform.sdk);
          let dependency = builds.get(`${unit.module}\n${platform.modules}`);
          if (!dependency) {
            dependency = add(unit, platform);
            added.push(dependency);
          }
          build.dependencies.push(dependency);
        }
      round = added;
    }
    return [...builds.values()];
  }

  /**
   * Stand-ins for the modules from outside the package or project that the toolchain cannot load
   * for a platform: without one, the compiler stops importing a file's modules at the first it
   * cannot find.
   */
  async standIns(builds: readonly Build[]) {
    const wanted = new Map<Platform, Set<string>>();
    for (const { platform, imports } of builds)
      for (const module of imports) {
        if (this.named.has(module)) continue;
        const into = wanted.get(platform);
        if (into) into.add(module);
        else wanted.set(platform, new Set([module]));
      }
    const probes = path.join(this.work, "probes");
    await mkdir(probes);
    const empty = path.join(this.work, "empty.swift");
    await writeFile(empty, "");
    const jobs = [...wanted].flatMap(([platform, modules]) =>
      [...modules].sort().map((module) => ({ platform, module })),
    );
    await inParallel([...jobs.entries()], async ([index, { platform, module }]) => {
      const probe = path.join(probes, `${index}.swift`);
      await writeFile(probe, `import ${module}\n`);
      const checked = await this.job(`probe-${index}`, [
        "-typecheck",
        ...platform.options,
        "-module-name",
        "LayerMapProbe",
        probe,
      ]);
      if (checked.code === 0 && !/\berror:/u.test(checked.stderr)) return;
      platform.stubbed.add(module);
      await this.job(`stub-${index}`, [
        "-emit-module",
        ...platform.options,
        "-module-name",
        module,
        "-parse-as-library",
        empty,
        "-o",
        path.join(platform.stubs, `${module}.swiftmodule`),
      ]);
    });
  }

  /** The modules other builds import, built in dependency order, errors and all. */
  async dependencies(builds: readonly Build[]) {
    const needed = new Set(builds.flatMap((build) => build.dependencies));
    const order = swiftBuildOrder(builds, (build) => build.dependencies);
    for (const [index, build] of order.entries()) {
      if (!needed.has(build)) continue;
      await this.job(`module-${index}`, [
        "-emit-module",
        ...this.options(build),
        "-experimental-allow-module-with-compiler-errors",
        "-experimental-skip-non-inlinable-function-bodies",
        "-enable-testing",
        ...build.unit.files.map((file) => this.source(file)),
        "-o",
        path.join(build.platform.modules, `${build.unit.module}.swiftmodule`),
      ]);
    }
  }

  /**
   * Each file's AST in each unit that compiles it, in batches of primary files that see the rest
   * of their module.
   */
  async dump(builds: readonly Build[]) {
    const batches: { build: Build; primaries: string[] }[] = [];
    // Each unit's files as its own platform compiles them: a build for another only gives code
    // there its module.
    for (const build of builds)
      if (build.platform === build.unit.platform)
        for (let index = 0; index < build.unit.files.length; index += BATCH)
          batches.push({ build, primaries: build.unit.files.slice(index, index + BATCH) });
    let count = 0;
    const dumpBatch = async (build: Build, primaries: readonly string[]) => {
      const { unit } = build;
      const batch = count++;
      const chosen = new Set(primaries);
      const outputs = primaries.map((_, index) =>
        path.join(this.outputs, `${batch}-${index}.json`),
      );
      const ran = await this.job(`dump-${batch}`, [
        "-dump-ast",
        "-dump-ast-format",
        "json",
        ...this.options(build),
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
        if (!existsSync(output)) missing.push(file);
        else if (unit.owned.has(file)) this.dumps.set(file, output);
        else {
          const into = this.aliases.get(file);
          if (into) into.push(output);
          else this.aliases.set(file, [output]);
        }
      });
      return missing;
    };
    await inParallel(batches, async ({ build, primaries }) => {
      const missing = await dumpBatch(build, primaries);
      // A compiler crash on one file loses its batch: the others are dumped one at a time.
      if (primaries.length > 1) for (const file of missing) await dumpBatch(build, [file]);
    });
  }

  extractInput(): SwiftExtractInput {
    const moduleOf = new Map<string, string>();
    const modules = new Map<string, string>();
    const unloaded = new Map<string, ReadonlySet<string>>();
    const renamed = new Map<string, string>();
    const compiledIn = new Map<string, number>();
    for (const unit of this.units)
      for (const file of unit.files) compiledIn.set(file, (compiledIn.get(file) ?? 0) + 1);
    for (const unit of this.units) {
      for (const file of unit.owned) moduleOf.set(file, unit.module);
      // An import of a module points to its file nearest its directory's root: of the files only
      // it compiles, where it has any, rather than those it shares with other targets.
      const own = unit.files.filter((file) => compiledIn.get(file) === 1);
      const [first] = [...(own.length ? own : unit.owned.size ? unit.owned : unit.files)].sort(
        (left, right) =>
          left.split("/").length - right.split("/").length || (left < right ? -1 : 1),
      );
      if (first) modules.set(unit.module, first);
      unloaded.set(unit.module, unit.platform.stubbed);
      if (unit.module !== unit.name) renamed.set(unit.module, unit.name);
    }
    const all = [...moduleOf.keys(), ...this.excluded].sort();
    const parse = (output: string) => {
      try {
        return JSON.parse(readFileSync(output, "utf8")) as SwiftAstNode;
      } catch {
        return undefined;
      }
    };
    return {
      files: all.map((file) => ({
        path: file,
        module: moduleOf.get(file) ?? "",
        text: Buffer.from(this.message.files[file] ?? "", "utf8"),
      })),
      ast: (file) => {
        const output = this.dumps.get(file);
        return output ? parse(output) : undefined;
      },
      aliases: (file) => (this.aliases.get(file) ?? []).flatMap((output) => parse(output) ?? []),
      modules,
      renamed,
      unloaded,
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
    const compile = new SwiftCompile(message, work);
    await compile.host();
    trace.phase = "SOURCE_FILES";
    await compile.write();
    await compile.plan();
    trace.phase = "SOURCE_AST";
    const builds = await compile.builds();
    await compile.standIns(builds);
    await compile.dependencies(builds);
    await compile.dump(builds);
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
