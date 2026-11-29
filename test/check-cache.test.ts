import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { DatabaseSync } from "@photostructure/sqlite";
import { LayerMap, mapDatabasePath } from "../src/layermap";
import type { MapChangesData } from "../src/project-map-changes";
import { analyzers, project, sandbox, signal } from "./support";

const run = promisify(execFile);

const FILES = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src", "test"] }),
  "src/store.ts": "export function markRead(id: number) {\n  return id;\n}\n",
  "test/store.test.ts":
    'import { markRead } from "../src/store";\n\nexport function testMarkRead() {\n  return markRead(2);\n}\n',
  "assets/logo.png": "\u0000PNG-one",
};

async function changed() {
  const { root, write } = await project(FILES);
  await run("git", ["add", "-A"], { cwd: root });
  await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"], {
    cwd: root,
  });
  await write("src/store.ts", "export function markRead(id: number) {\n  return id + 1;\n}\n");
  return { root, write };
}

async function open(root: string, codeDigest?: string) {
  const cacheDirectory = path.join(await sandbox(), "cache");
  const map = await LayerMap.open({
    project: root,
    cacheDirectory,
    analyzers: await analyzers(),
    ...(codeDigest ? { codeDigest } : {}),
  });
  const kept = () => {
    const database = new DatabaseSync(mapDatabasePath(cacheDirectory, map.project));
    try {
      return database
        .prepare("SELECT result_key, result_json FROM project_map_check_results")
        .all();
    } finally {
      database.close();
    }
  };
  const rewrite = (json: string) => {
    const database = new DatabaseSync(mapDatabasePath(cacheDirectory, map.project));
    try {
      database.prepare("UPDATE project_map_check_results SET result_json = ?").run(json);
    } finally {
      database.close();
    }
  };
  return { map, kept, rewrite };
}

test("a check of the inputs an earlier one read gives the result that one kept", async (t) => {
  const { root } = await changed();
  const { map, kept, rewrite } = await open(root, "code-1");
  t.after(() => map.close());

  const first = await map.checkChanges({ format: "json" }, signal());
  assert.equal(kept().length, 1);
  // What the next check reads is the kept result, not a trace of its own.
  const marked = { ...first.data, checkByHand: ["kept"] };
  rewrite(JSON.stringify({ data: marked }));
  const again = await map.checkChanges({ format: "json" }, signal());
  assert.deepEqual(again.data.checkByHand, ["kept"]);
  assert.equal(again.text, JSON.stringify(marked));

  // Other tests or another format are other checks.
  await map.checkChanges({ format: "json", tests: ["test/store.test.ts"] }, signal());
  await map.checkChanges({}, signal());
  assert.equal(kept().length, 3);
  const text = await map.checkChanges({}, signal());
  assert.match(text.text, /src\/store\.ts/u);
});

test("the data of a check is kept by the commit its base names, however the base is written", async (t) => {
  const { root } = await changed();
  const { map, kept, rewrite } = await open(root, "code-1");
  t.after(() => map.close());
  const commit = (await run("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();

  const first = await map.checkChanges({ format: "json" }, signal());
  rewrite(JSON.stringify({ data: { ...first.data, checkByHand: ["kept"] } }));
  for (const base of ["main", commit, commit.slice(0, 10)]) {
    const again = await map.checkChanges({ format: "json", base }, signal());
    assert.deepEqual(again.data.checkByHand, ["kept"]);
    // The data names the base as this check was given it.
    assert.equal(again.data.base, base);
    assert.equal(JSON.parse(again.text).base, base);
  }
  assert.equal(kept().length, 1);

  // The text's title names the base as it was written, so each spelling is a check of its own.
  const text = await map.checkChanges({ base: "main" }, signal());
  assert.match(text.text, /against main /u);
  await map.checkChanges({ base: commit }, signal());
  assert.equal(kept().length, 3);
});

test("a change of a file the map knows by its size alone is another check", async (t) => {
  const { root, write } = await changed();
  const { map } = await open(root, "code-1");
  t.after(() => map.close());

  const before = await map.checkChanges({ format: "json" }, signal());
  assert.deepEqual(
    before.data.files.map((file) => file.path),
    ["src/store.ts"],
  );
  // The same size, other content: the working version is the same, the diff is not.
  await write("assets/logo.png", "\u0000PNG-two");
  const after = (await map.checkChanges({ format: "json" }, signal())).data as MapChangesData;
  assert.deepEqual(after.files.map((file) => file.path).sort(), [
    "assets/logo.png",
    "src/store.ts",
  ]);
});

test("a check keeps nothing without the digest of the code running it", async (t) => {
  const { root } = await changed();
  const { map, kept } = await open(root);
  t.after(() => map.close());

  await map.checkChanges({ format: "json" }, signal());
  assert.equal(kept().length, 0);
});
