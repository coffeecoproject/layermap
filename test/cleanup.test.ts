import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "@photostructure/sqlite";
import { pruneCache } from "../src/agent/environment";
import { launcherScript } from "../src/agent/launcher";
import { mapDatabasePath, openMapDatabase } from "../src/layermap";
import { FILES, openMap, project, sandbox, signal } from "./support";

const DAY = 24 * 60 * 60 * 1000;
// A map as schema 2 left it, before LayerMap recorded the versions processes hold.
// A database from before schema 3, which had neither the holds nor the stored compiles.
const BEFORE_HOLDS =
  "DROP TABLE layermap_version_holds; DROP TABLE layermap_commit_versions; DROP TABLE project_map_compile_results; DROP TABLE project_map_language_states; DROP TABLE project_map_check_results;";

test("a project keeps its three most recent map versions as its files change", async (t) => {
  const { root, write } = await project(FILES);
  const cache = path.join(await sandbox(), "cache");
  const map = await openMap(root, cache);
  t.after(() => map.close());
  const versions = new Set<string>();
  for (let edit = 0; edit < 5; edit++) {
    await write(
      "src/target.ts",
      `export function target(value: number): number {\n  return value * ${edit + 2};\n}\n`,
    );
    versions.add(await map.refresh(signal()));
  }
  assert.equal(versions.size, 5);
  const database = new DatabaseSync(mapDatabasePath(cache, map.project), { readOnly: true });
  try {
    const kept = database.prepare("SELECT version_ref FROM project_code_versions").all();
    assert.equal(kept.length, 3);
    assert.equal(Number(database.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum), 2);
    // Nothing is left that no kept version lists.
    assert.equal(
      Number(
        database
          .prepare(`SELECT count(*) AS count FROM project_map_units unit WHERE NOT EXISTS (
          SELECT 1 FROM project_map_version_units used WHERE used.unit_ref = unit.unit_ref)`)
          .get()?.count,
      ),
      0,
    );
  } finally {
    database.close();
  }
  const callers = await map.explore(
    { path: "src/target.ts", name: "target", direction: "INCOMING", depth: 2 },
    signal(),
  );
  assert.match(callers.text, /← called by src\/helper\.ts: helper/u);
});

test("a database from before versions were pruned is rewritten to return freed space", async () => {
  const file = path.join(await sandbox(), "map.sqlite");
  openMapDatabase(file).close();
  const old = new DatabaseSync(file);
  old.exec(`${BEFORE_HOLDS} PRAGMA auto_vacuum = NONE; VACUUM; PRAGMA user_version = 1;`);
  old.close();
  const upgraded = openMapDatabase(file);
  try {
    assert.equal(Number(upgraded.prepare("PRAGMA user_version").get()?.user_version), 5);
    assert.equal(Number(upgraded.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum), 2);
  } finally {
    upgraded.close();
  }
});

test("a database from before versions were held gets the tables that hold them", async (t) => {
  const { root } = await project(FILES);
  const cache = path.join(await sandbox(), "cache");
  const file = mapDatabasePath(cache, root);
  openMapDatabase(file).close();
  const old = new DatabaseSync(file);
  old.exec(`${BEFORE_HOLDS} PRAGMA user_version = 2;`);
  old.close();
  const map = await openMap(root, cache);
  t.after(() => map.close());
  const overview = await map.explore({ path: "." }, signal());
  assert.match(overview.text, /src\//u);
});

test("a database from before check results were kept gets the table that keeps them", async () => {
  const file = path.join(await sandbox(), "map.sqlite");
  openMapDatabase(file).close();
  const old = new DatabaseSync(file);
  old.exec("DROP TABLE project_map_check_results; PRAGMA user_version = 4;");
  old.close();
  const upgraded = openMapDatabase(file);
  try {
    assert.equal(Number(upgraded.prepare("PRAGMA user_version").get()?.user_version), 5);
    assert.equal(
      Number(
        upgraded.prepare("SELECT count(*) AS count FROM project_map_check_results").get()?.count,
      ),
      0,
    );
  } finally {
    upgraded.close();
  }
});

test("the cache drops maps unused for 30 days, and a checkout drops other builds unused for a day", async () => {
  const cache = path.join(await sandbox(), "cache");
  const now = Date.now();
  const age = async (target: string, days: number) => {
    const when = (now - days * DAY) / 1000;
    await utimes(target, when, when);
  };
  const projects = path.join(cache, "projects");
  for (const [name, days] of [
    ["stale", 31],
    ["recent", 2],
  ] as const) {
    await mkdir(path.join(projects, name), { recursive: true });
    await writeFile(path.join(projects, name, "last-used"), "");
    await age(path.join(projects, name, "last-used"), days);
  }
  const builds = path.join(cache, "analyzers");
  for (const [name, days] of [
    ["superseded", 2],
    ["fresh", 0.5],
    ["interrupted.123", 0.1],
  ] as const) {
    await mkdir(path.join(builds, name), { recursive: true });
    await age(path.join(builds, name), days);
  }
  // Built long ago, and marked by a server that still runs it.
  await mkdir(path.join(builds, "running"));
  await writeFile(path.join(builds, "running", "last-used"), "");
  await age(path.join(builds, "running"), 3);
  const current = path.join(await sandbox(), "current");
  await mkdir(current);
  await pruneCache(cache, current, now);
  const exists = async (target: string) => !!(await stat(target).catch(() => undefined));
  assert.equal(await exists(path.join(projects, "stale")), false);
  assert.equal(await exists(path.join(projects, "recent")), true);
  assert.equal(await exists(path.dirname(mapDatabasePath(cache, current))), true);
  assert.equal(await exists(path.join(builds, "superseded")), false);
  assert.equal(await exists(path.join(builds, "fresh")), true);
  assert.equal(await exists(path.join(builds, "running")), true);
  assert.equal(await exists(path.join(builds, "interrupted.123")), false);
  // A published package ships its analyzers, and leaves the builds of checkouts to them.
  await pruneCache(cache, current, now + 10 * DAY, undefined, { LAYERMAP_ANALYZERS: builds });
  assert.equal(await exists(path.join(builds, "fresh")), true);
});

test("the cache drops a project's map once its directory is removed", async (t) => {
  const cache = path.join(await sandbox(), "cache");
  const projects = path.join(cache, "projects");
  const worktrees = await sandbox();
  for (const name of ["removed", "kept", "unreadable"]) {
    await mkdir(path.join(projects, name), { recursive: true });
    await writeFile(path.join(projects, name, "last-used"), path.join(worktrees, name, "project"));
  }
  await mkdir(path.join(worktrees, "kept", "project"), { recursive: true });
  // A directory LayerMap may not look into may still hold the project.
  const locked = process.platform !== "win32";
  if (locked) {
    await mkdir(path.join(worktrees, "unreadable", "project"), { recursive: true });
    await chmod(path.join(worktrees, "unreadable"), 0);
    t.after(() => chmod(path.join(worktrees, "unreadable"), 0o700));
  }
  // A map from before the marker named its directory waits out its 30 days.
  await mkdir(path.join(projects, "unnamed"));
  await writeFile(path.join(projects, "unnamed", "last-used"), "");
  const current = path.join(await sandbox(), "current");
  await mkdir(current);
  await pruneCache(cache, current, Date.now());
  const exists = async (target: string) => !!(await stat(target).catch(() => undefined));
  assert.equal(await exists(path.join(projects, "removed")), false);
  assert.equal(await exists(path.join(projects, "kept")), true);
  if (locked) assert.equal(await exists(path.join(projects, "unreadable")), true);
  assert.equal(await exists(path.join(projects, "unnamed")), true);
  const own = path.join(path.dirname(mapDatabasePath(cache, current)), "last-used");
  assert.equal(await readFile(own, "utf8"), current);
});

test("a capture empties the write-ahead log that a large write left, while another process holds the map", async (t) => {
  const { root } = await project(FILES);
  const cache = path.join(await sandbox(), "cache");
  const map = await openMap(root, cache);
  t.after(() => map.close());
  await map.refresh(signal());
  // Another connection keeps the log from being removed on close, as another session's server does.
  const file = mapDatabasePath(cache, map.project);
  const other = new DatabaseSync(file);
  t.after(() => other.close());
  // One large transaction, as a build writes, which the log holds whole.
  other.exec("BEGIN; CREATE TABLE written (data BLOB);");
  for (let block = 0; block < 40; block++)
    other.exec("INSERT INTO written VALUES (randomblob(1024 * 1024))");
  other.exec("COMMIT");
  const journal = async () => (await stat(`${file}-wal`)).size;
  assert.ok((await journal()) > 32 * 1024 * 1024);
  await map.refresh(signal());
  // What the capture itself writes after emptying it stays.
  assert.ok((await journal()) < 1024 * 1024);
});

test("the cache drops versions npx installed beside this one a week after it installed an older one", async () => {
  const npx = path.join(await sandbox(), "_npx");
  const now = Date.now();
  const install = async (
    name: string,
    requested: Record<string, string>,
    version: string,
    days: number,
  ) => {
    const directory = path.join(npx, name);
    await mkdir(path.join(directory, "node_modules", "layermap"), { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ dependencies: requested }),
    );
    await writeFile(
      path.join(directory, "node_modules", "layermap", "package.json"),
      JSON.stringify({ name: "layermap", version }),
    );
    const when = (now - days * DAY) / 1000;
    await utimes(directory, when, when);
    return directory;
  };
  const own = await install("own", { layermap: "^0.1.22" }, "0.1.22", 30);
  const old = await install("old", { layermap: "^0.1.9" }, "0.1.9", 8);
  const recent = await install("recent", { layermap: "^0.1.21" }, "0.1.21", 2);
  const newer = await install("newer", { layermap: "^0.2.0" }, "0.2.0", 30);
  const shared = await install("shared", { layermap: "^0.1.0", other: "1.0.0" }, "0.1.0", 30);
  const cache = path.join(await sandbox(), "cache");
  const current = path.join(await sandbox(), "current");
  await mkdir(current);
  await pruneCache(cache, current, now, path.join(own, "node_modules", "layermap"));
  const exists = async (target: string) => !!(await stat(target).catch(() => undefined));
  assert.equal(await exists(own), true);
  assert.equal(await exists(old), false, "an older version a week after npx installed it");
  assert.equal(await exists(recent), true, "a session started before the update may still run it");
  assert.equal(await exists(newer), true);
  assert.equal(await exists(shared), true, "npx installed it with another package");
});

test("the cache keeps the machine's version, drops another a week after its last use, and npx's older copies", async () => {
  const cache = path.join(await sandbox(), "cache");
  const versions = path.join(cache, "versions");
  const now = Date.now();
  const install = async (name: string, days: number, marked: boolean) => {
    const directory = path.join(versions, name);
    await mkdir(path.join(directory, "node_modules", "layermap"), { recursive: true });
    await writeFile(
      path.join(directory, "node_modules", "layermap", "package.json"),
      JSON.stringify({ name: "layermap", version: name.replace(/^\.|-.*$/gu, "") }),
    );
    const when = (now - days * DAY) / 1000;
    if (marked) {
      await writeFile(path.join(directory, "last-used"), "");
      await utimes(path.join(directory, "last-used"), when, when);
    }
    await utimes(directory, when, when);
    return directory;
  };
  const own = await install("0.1.25", 30, true);
  const unused = await install("0.1.24", 8, true);
  const recent = await install("0.1.23", 6, true);
  const machine = await install("0.1.20", 30, true);
  const newest = await install("0.1.30", 30, true);
  const interrupted = await install(".0.1.26-a", 0.1, false);
  const installing = await install(".0.1.26-b", 0.01, false);
  await writeFile(path.join(versions, "latest-checked"), "");
  await utimes(
    path.join(versions, "latest-checked"),
    (now - 30 * DAY) / 1000,
    (now - 30 * DAY) / 1000,
  );
  // npx's copies from before the launcher, in npm's cache.
  const npm = path.join(await sandbox(), "npm");
  const npx = async (name: string, version: string, days: number) => {
    const directory = path.join(npm, "_npx", name);
    await mkdir(path.join(directory, "node_modules", "layermap"), { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ dependencies: { layermap: version } }),
    );
    await writeFile(
      path.join(directory, "node_modules", "layermap", "package.json"),
      JSON.stringify({ name: "layermap", version }),
    );
    await utimes(directory, (now - days * DAY) / 1000, (now - days * DAY) / 1000);
    return directory;
  };
  const npxOld = await npx("old", "0.1.20", 8);
  const npxRecent = await npx("recent", "0.1.24", 2);
  const current = path.join(await sandbox(), "current");
  await mkdir(current);
  const prune = () =>
    pruneCache(cache, current, now, path.join(own, "node_modules", "layermap"), {
      LAYERMAP_HOME: cache,
      npm_config_cache: npm,
    });
  const exists = async (target: string) => !!(await stat(target).catch(() => undefined));

  // With no version named the machine's, as before any launcher named one, none goes.
  await prune();
  assert.equal(await exists(unused), true);
  assert.equal(await exists(interrupted), true);

  // The maps of versions a command line was given in LAYERMAP_VERSION go with the version.
  const pinned = (name: string) => path.join(cache, "pinned", name);
  for (const name of ["0.1.24", "0.1.23"]) await mkdir(pinned(name), { recursive: true });
  await writeFile(path.join(versions, "current"), "0.1.20\n");
  await prune();
  assert.equal(await exists(own), true);
  assert.ok(now - (await stat(path.join(own, "last-used"))).mtimeMs < DAY, "the running one");
  assert.equal(await exists(unused), false);
  assert.equal(await exists(recent), true, "a server may still run it");
  assert.equal(await exists(machine), true, "every start runs it");
  assert.equal(await exists(newest), false, "a newer one the machine is not on is not kept for it");
  assert.equal(await exists(path.join(versions, "latest-checked")), true);
  assert.equal(await exists(path.join(versions, "current")), true);
  assert.equal(await exists(interrupted), false);
  assert.equal(await exists(installing), true, "another launcher may be installing it");
  assert.equal(await exists(npxOld), false);
  assert.equal(await exists(npxRecent), true);
  assert.equal(await exists(pinned("0.1.24")), false);
  assert.equal(await exists(pinned("0.1.23")), true);
});

// A setup run on another version wrote its own launchers; the machine's version keeps them to its
// own, and writes none setup did not.
test("the machine's version rewrites the launchers setup wrote from its own", async () => {
  const cache = path.join(await sandbox(), "cache");
  const install = async (version: string) => {
    const installed = path.join(cache, "versions", version, "node_modules", "layermap");
    await mkdir(path.join(installed, "dist"), { recursive: true });
    await writeFile(
      path.join(installed, "dist", "launcher.mjs"),
      `const ARGUMENTS = __ARGUMENTS__; // ${version}\n`,
    );
    return installed;
  };
  const old = await install("1.0.0");
  const machine = await install("1.0.1");
  await writeFile(path.join(cache, "versions", "current"), "1.0.1\n");
  await writeFile(path.join(cache, "server.mjs"), "// an older launcher\n");
  const project = path.join(await sandbox(), "project");
  await mkdir(project);
  const env = { LAYERMAP_HOME: cache };
  await pruneCache(cache, project, Date.now(), old, env);
  assert.equal(await readFile(path.join(cache, "server.mjs"), "utf8"), "// an older launcher\n");
  await pruneCache(cache, project, Date.now(), machine, env);
  assert.equal(
    await readFile(path.join(cache, "server.mjs"), "utf8"),
    launcherScript(`const ARGUMENTS = __ARGUMENTS__; // 1.0.1\n`),
  );
  assert.equal(existsSync(path.join(cache, "cli.mjs")), false);
});
