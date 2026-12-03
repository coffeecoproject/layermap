import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GitRunner } from "../git-runner";
import { type LayerMapAnalyzers, mapDatabasePath } from "../layermap";
import { executableName } from "../platform";
import { discoverJavaRuntime } from "../project-map-process";
import { launcherTemplate, refreshLaunchers } from "./launcher";

/** The layermap package around this module, whether run from its sources or from its bundle. */
export const packageRoot = (() => {
  for (let directory = path.dirname(fileURLToPath(import.meta.url)); ; ) {
    const manifest = path.join(directory, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === "layermap")
      return directory;
    if (path.dirname(directory) === directory) throw new Error("LayerMap cannot find its package.");
    directory = path.dirname(directory);
  }
})();

export const packageVersion = async (): Promise<string> =>
  JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8")).version;

// LayerMap's directory in the user's cache, by each system's convention.
const userCache = (env: NodeJS.ProcessEnv): string => {
  if (process.platform === "darwin") return path.join(homedir(), "Library", "Caches", "layermap");
  if (process.platform === "win32")
    return path.join(
      env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local"),
      "layermap",
      "Cache",
    );
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "layermap");
};

/**
 * Maps and built analyzers live in the user's cache, never inside a project; LAYERMAP_CACHE names
 * another directory for them.
 */
export const cacheDirectory = (env: NodeJS.ProcessEnv = process.env): string =>
  env.LAYERMAP_CACHE ? path.resolve(env.LAYERMAP_CACHE) : userCache(env);

/**
 * Where LayerMap itself is installed: the versions agents start, as versions/<version>, and the
 * launcher setup registers. The user's cache as well, unless LAYERMAP_HOME names another
 * directory. LAYERMAP_CACHE does not move it: a caller that keeps its maps apart, a test say, runs
 * the versions already installed rather than installing them again beside its maps.
 */
export const installDirectory = (env: NodeJS.ProcessEnv = process.env): string =>
  env.LAYERMAP_HOME ? path.resolve(env.LAYERMAP_HOME) : userCache(env);

/**
 * The project an agent works in: the Git work tree around the directory. Maps are built from
 * what Git lists, so a directory outside any work tree has none.
 */
export const projectDirectory = async (
  directory: string,
): Promise<Readonly<{ directory: string; git: boolean }>> => {
  try {
    const { stdout } = await new GitRunner().run(["rev-parse", "--show-toplevel"], {
      cwd: directory,
      timeoutMs: 10_000,
    });
    return { directory: stdout.toString().trim(), git: true };
  } catch {
    return { directory: path.resolve(directory), git: false };
  }
};

type StoredAnalyzers = { [K in keyof LayerMapAnalyzers]: Record<string, unknown> };
const relativeTo = (directory: string, value: StoredAnalyzers): StoredAnalyzers =>
  Object.fromEntries(
    Object.entries(value).map(([language, resources]) => [
      language,
      Object.fromEntries(
        Object.entries(resources).map(([key, field]) => [
          key,
          key.endsWith("Path") && typeof field === "string" && field.startsWith(directory)
            ? path.relative(directory, field)
            : field,
        ]),
      ),
    ]),
  ) as StoredAnalyzers;
/**
 * A published package names its platform files by placeholder: the TypeScript compiler that npm
 * installed for this platform with the typescript dependency, and go-map built for each platform.
 */
const resolvePlaceholder = (field: string): string => {
  if (field === "@typescript/native") {
    const compiler = createRequire(
      createRequire(import.meta.url).resolve("typescript/package.json"),
    );
    const native = `@typescript/typescript-${process.platform}-${process.arch}/package.json`;
    return path.join(path.dirname(compiler.resolve(native)), "lib", executableName("tsc"));
  }
  const resolved = field
    .replaceAll("{platform}", process.platform)
    .replaceAll("{arch}", process.arch);
  // go-map is built per platform under its own name; Windows runs it as go-map.exe.
  return field.includes("{platform}") ? executableName(resolved) : resolved;
};
const absoluteIn = (directory: string, value: StoredAnalyzers): LayerMapAnalyzers =>
  Object.fromEntries(
    Object.entries(value).map(([language, resources]) => [
      language,
      Object.fromEntries(
        Object.entries(resources).map(([key, field]) => {
          if (!key.endsWith("Path") || typeof field !== "string") return [key, field];
          const resolved = resolvePlaceholder(field);
          return [key, path.isAbsolute(resolved) ? resolved : path.join(directory, resolved)];
        }),
      ),
    ]),
  ) as LayerMapAnalyzers;

const readAnalyzers = async (directory: string): Promise<LayerMapAnalyzers | undefined> => {
  const file = path.join(directory, "analyzers.json");
  if (!existsSync(file)) return undefined;
  const analyzers = absoluteIn(directory, JSON.parse(await readFile(file, "utf8")));
  // A published package names no JDK: Java maps use the one found on this machine, if any.
  return analyzers.java.runtimePath
    ? analyzers
    : { ...analyzers, java: { ...analyzers.java, ...discoverJavaRuntime() } };
};

/**
 * Identity of LayerMap's code: in a checkout its sources, so any edit gives another build directory
 * and another check result; in a published package, whose code a version fixes, its manifest.
 */
export const sourceDigest = async (): Promise<string> => {
  const hash = createHash("sha256").update(await readFile(path.join(packageRoot, "package.json")));
  for (const part of ["src", "go-map", "java-map", "scripts"]) {
    const directory = path.join(packageRoot, part);
    if (!existsSync(directory)) continue;
    for (const entry of (await readdir(directory, { recursive: true })).sort()) {
      const file = path.join(directory, entry);
      const info = await stat(file);
      if (info.isFile()) hash.update(`${part}/${entry}\0${info.size}\0${info.mtimeMs}\0`);
    }
  }
  return hash.digest("hex").slice(0, 16);
};

/**
 * The analyzers to run: LAYERMAP_ANALYZERS, the ones a published package ships, or, in a
 * checkout, a build kept in the cache until the analyzer sources change.
 */
export async function resolveAnalyzers(
  cache: string,
  log: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LayerMapAnalyzers> {
  for (const directory of [env.LAYERMAP_ANALYZERS, path.join(packageRoot, "analyzers")]) {
    const analyzers = directory && (await readAnalyzers(path.resolve(directory)));
    if (analyzers) return analyzers;
  }
  const directory = path.join(cache, "analyzers", await sourceDigest());
  const built = await readAnalyzers(directory);
  if (built) {
    await markInUse(directory);
    return built;
  }
  log("Building the language analyzers (once per LayerMap version)...");
  const staging = `${directory}.${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true, mode: 0o700 });
  // Only a checkout builds analyzers; the specifier is computed so a bundle does not take esbuild in.
  const builder = new URL("../../scripts/build.mjs", import.meta.url).href;
  const { buildProjectMapParser }: typeof import("../../scripts/build.mjs") = await import(builder);
  const parser = await buildProjectMapParser(staging);
  const stored = relativeTo(staging, {
    typescript: parser.resources,
    go: parser.goResources,
    python: parser.pythonResources,
    java: parser.javaResources,
    swift: parser.swiftResources,
  });
  await writeFile(path.join(staging, "analyzers.json"), `${JSON.stringify(stored, null, 2)}\n`);
  // Another process may have finished the same build first; either result is the same.
  await rename(staging, directory).catch(() => rm(staging, { recursive: true, force: true }));
  await markInUse(directory);
  return (await readAnalyzers(directory)) as LayerMapAnalyzers;
}

const DAY = 24 * 60 * 60 * 1000;
const MARK_EVERY_MS = 10 * 60 * 1000;
const marked = new Set<string>();

const touch = async (file: string, now = Date.now()) => {
  await writeFile(file, "");
  await utimes(file, now / 1000, now / 1000);
};
// A checkout's build stays while a process runs it, which marks it as used every few minutes: a
// server started before its sources changed runs the build it started with for as long as it runs.
async function markInUse(build: string) {
  const file = path.join(build, "last-used");
  await touch(file);
  if (marked.has(build)) return;
  marked.add(build);
  setInterval(() => void touch(file).catch(() => undefined), MARK_EVERY_MS).unref();
}

// When a directory was last used: its marker's time, or for one with none its own.
const lastUsed = async (directory: string) => {
  const marker = path.join(directory, "last-used");
  return (await stat(existsSync(marker) ? marker : directory).catch(() => undefined))?.mtimeMs;
};

/**
 * Keeps the cache to what is in use: a project's map goes with its directory (a removed worktree's
 * map is as large as the repository's own) or after 30 days unused. Only a checkout builds its
 * analyzers into the cache, so only one tidies them: another checkout's build goes a day after the
 * last process running it marked it, and an interrupted build after an hour. The versions of
 * LayerMap in installDirectory, about 100 MB apiece, are kept to the current one and those in use
 * (installed is this package's directory).
 */
export async function pruneCache(
  cache: string,
  project: string,
  now = Date.now(),
  installed = packageRoot,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const used = path.join(path.dirname(mapDatabasePath(cache, project)), "last-used");
  await mkdir(path.dirname(used), { recursive: true, mode: 0o700 });
  // The marker names the project directory, which the map's own path only digests.
  await writeFile(used, project);
  await utimes(used, now / 1000, now / 1000);
  const projects = path.join(cache, "projects");
  for (const name of await readdir(projects).catch(() => [])) {
    const directory = path.join(projects, name);
    const last = await lastUsed(directory);
    const owner = await readFile(path.join(directory, "last-used"), "utf8").catch(() => "");
    if ((last !== undefined && now - last > 30 * DAY) || (owner !== "" && (await gone(owner))))
      await rm(directory, { recursive: true, force: true });
  }
  if (!env.LAYERMAP_ANALYZERS && !existsSync(path.join(packageRoot, "analyzers"))) {
    const builds = path.join(cache, "analyzers");
    const current = await sourceDigest();
    for (const name of await readdir(builds).catch(() => [])) {
      if (name === current) continue;
      const last = await lastUsed(path.join(builds, name));
      if (last !== undefined && now - last > (name.includes(".") ? DAY / 24 : DAY))
        await rm(path.join(builds, name), { recursive: true, force: true });
    }
  }
  const own = path.dirname(path.dirname(installed));
  const versions = path.join(installDirectory(env), "versions");
  const launched = path.dirname(own) === versions;
  if (launched) await pruneVersions(versions, installed, now);
  // npx installed the versions agents started before the launcher, and still does for clients
  // given `npx layermap mcp`: in npm's cache, which a .npmrc may move where this does not look.
  const npx = launched
    ? path.join(
        env.npm_config_cache ||
          (process.platform === "win32"
            ? path.join(env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local"), "npm-cache")
            : path.join(homedir(), ".npm")),
        "_npx",
      )
    : path.dirname(own);
  if (path.basename(path.dirname(installed)) === "node_modules" && path.basename(npx) === "_npx")
    await pruneNpxInstalls(npx, installed, now);
}

// Only a directory known not to exist; one LayerMap may not read is kept.
const gone = (directory: string) =>
  stat(directory).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );

// The launcher installs versions as versions/<version> and names the machine's in versions/current,
// and marks the one it runs as used at each start and every few minutes while it runs it. The
// current one stays; another goes a week after its last use, by when each server running it has
// moved to the current one, and an interrupted install, a directory named .<version>-…, after an
// hour. With no version named there is no telling which to keep, so none goes. The running one is
// marked too, and when it is the current one it rewrites the launchers setup wrote from its own.
async function pruneVersions(versions: string, installed: string, now: number) {
  const own = path.dirname(path.dirname(installed));
  await touch(path.join(own, "last-used"), now);
  const current = (await readFile(path.join(versions, "current"), "utf8").catch(() => "")).trim();
  if (!current) return;
  if (path.basename(own) === current) {
    const template = launcherTemplate(installed);
    if (template) await refreshLaunchers(path.dirname(versions), template);
  }
  for (const name of await readdir(versions).catch(() => [])) {
    const installing = name.startsWith(".");
    if (name === current || (!installing && !/^\d+\.\d+\.\d+$/u.test(name))) continue;
    const directory = path.join(versions, name);
    const last = await lastUsed(directory);
    if (last !== undefined && now - last > (installing ? DAY / 24 : 7 * DAY))
      await rm(directory, { recursive: true, force: true });
  }
  // A command line given LAYERMAP_VERSION keeps that version's maps in pinned/<version>; they go
  // with the version, which it installs again if it is given it again.
  const pinned = path.join(path.dirname(versions), "pinned");
  for (const name of await readdir(pinned).catch(() => []))
    if (!existsSync(path.join(versions, name)))
      await rm(path.join(pinned, name), { recursive: true, force: true });
}

// npx installs a package as <npm cache>/_npx/<hash>/node_modules/layermap, with a manifest in
// <hash> that depends on it alone; any other directory there is not LayerMap's to remove. An older
// version than this one goes a week after npx installed it.
async function pruneNpxInstalls(npx: string, installed: string, now: number) {
  const own = path.dirname(path.dirname(installed));
  const manifest = async (file: string) =>
    JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as {
      version?: string;
      dependencies?: Record<string, string>;
    };
  const parts = (version: string | undefined) => version?.split(".").map(Number) ?? [];
  const current = parts((await manifest(path.join(installed, "package.json"))).version);
  const older = (version: number[]) => {
    for (let index = 0; index < 3; index++)
      if (version[index] !== current[index]) return (version[index] ?? 0) < (current[index] ?? 0);
    return false;
  };
  for (const name of await readdir(npx).catch(() => [])) {
    const directory = path.join(npx, name);
    if (directory === own) continue;
    const requested = (await manifest(path.join(directory, "package.json"))).dependencies ?? {};
    if (Object.keys(requested).join() !== "layermap") continue;
    const version = parts(
      (await manifest(path.join(directory, "node_modules", "layermap", "package.json"))).version,
    );
    if (version.length !== 3 || version.some(Number.isNaN) || !older(version)) continue;
    const at = (await stat(directory).catch(() => undefined))?.mtimeMs;
    if (at !== undefined && now - at > 7 * DAY)
      await rm(directory, { recursive: true, force: true });
  }
}
