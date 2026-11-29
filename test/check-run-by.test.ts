import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import type { MapChangesData } from "../src/project-map-changes";
import { openMap, project, signal } from "./support";

const run = promisify(execFile);

// A service with routes, tests requesting them, tests calling the service directly and through a
// helper of the tests, a test calling a route's handler through other code, and code no test runs.
const $ = "$";
const SERVICE = `export type Item = { id: number };
export function readItem() {
  return 1;
}
export function readStock() {
  return 2;
}
export function readPrice() {
  return 3;
}
`;
const FILES = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src", "test"] }),
  "src/paths.ts": 'export const ITEMS_PATH = "/api/v1/items";\n',
  "src/app.ts": `export class App {
  get(path: string, handler: () => unknown) {
    return [path, handler];
  }
  inject(request: { method: string; url: string }) {
    return request;
  }
}
`,
  "src/service.ts": SERVICE,
  "src/routes.ts": `import type { App } from "./app";
import { ITEMS_PATH } from "./paths";
import { readItem, readPrice } from "./service";

export function priceHandler() {
  return readPrice();
}
export function registerItemRoutes(app: App) {
  app.get(\`${$}{ITEMS_PATH}/:itemId\`, async () => readItem());
  app.get(\`${$}{ITEMS_PATH}/:itemId/price\`, priceHandler);
}
`,
  "src/direct.ts": `import { priceHandler } from "./routes";

export function viaCode() {
  return priceHandler();
}
`,
  "src/build.ts": `import { App } from "./app";
import { registerItemRoutes } from "./routes";

export function buildApp() {
  const app = new App();
  registerItemRoutes(app);
  return app;
}
`,
  "test/items.test.ts": `import { buildApp } from "../src/build";
import { ITEMS_PATH } from "../src/paths";

export function readsAnItem() {
  return buildApp().inject({ method: "GET", url: \`${$}{ITEMS_PATH}/1\` });
}
`,
  "test/service.test.ts": `import { readItem } from "../src/service";

export function callsReadItem() {
  return readItem();
}
`,
  "test/support/read.ts": `import { readItem } from "../../src/service";

export function readThroughHelper() {
  return readItem();
}
`,
  "test/helper.test.ts": `import { readThroughHelper } from "./support/read";

export function readsThroughTheHelper() {
  return readThroughHelper();
}
`,
  // A test whose code another test calls: the other runs what it calls too.
  "test/shared.test.ts": `import { readItem } from "../src/service";

export function readShared() {
  return readItem();
}
`,
  "test/uses-shared.test.ts": `import { readShared } from "./shared.test";

export function readsThroughAnotherTest() {
  return readShared();
}
`,
  "test/price.test.ts": `import { buildApp } from "../src/build";
import { ITEMS_PATH } from "../src/paths";

export function readsAPrice() {
  return buildApp().inject({ method: "GET", url: \`${$}{ITEMS_PATH}/1/price\` });
}
`,
  // Requests the price's route and calls its handler through other code: it calls the price.
  "test/both.test.ts": `import { buildApp } from "../src/build";
import { viaCode } from "../src/direct";
import { ITEMS_PATH } from "../src/paths";

export function readsAPriceTwice() {
  viaCode();
  return buildApp().inject({ method: "GET", url: \`${$}{ITEMS_PATH}/1/price\` });
}
`,
  "test/health.test.ts": `import { buildApp } from "../src/build";

export function startsTheApp() {
  return buildApp();
}
`,
};

async function changed() {
  const { root, write } = await project(FILES);
  await run("git", ["add", "-A"], { cwd: root });
  await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"], {
    cwd: root,
  });
  await write(
    "src/service.ts",
    SERVICE.replace("id: number", "id: string")
      .replace("return 1;", "return 10;")
      .replace("return 2;", "return 20;")
      .replace("return 3;", "return 30;"),
  );
  return root;
}

const check = async (root: string, given?: string[]) => {
  const map = await openMap(root);
  try {
    return JSON.parse(
      (await map.checkChanges({ format: "json", ...(given ? { tests: given } : {}) }, signal()))
        .text,
    ) as MapChangesData;
  } finally {
    await map.close();
  }
};

test("the data names the related tests running each changed declaration, by a call or a route", async () => {
  const root = await changed();
  const data = await check(root);
  const byDeclaration = Object.fromEntries(
    data.runBy.changed.map(({ declaration, calls, routes }) => [declaration, { calls, routes }]),
  );
  assert.deepEqual(
    byDeclaration,
    {
      // Called by tests, through a helper of the tests and through another test's code;
      // requested through its route by another, which is named only there.
      "src/service.ts: readItem f2-4": {
        calls: [
          "test/helper.test.ts",
          "test/service.test.ts",
          "test/shared.test.ts",
          "test/uses-shared.test.ts",
        ].sort((a, b) => rankOf(data, a) - rankOf(data, b) || a.localeCompare(b)),
        routes: ["test/items.test.ts"],
      },
      // No test runs it.
      "src/service.ts: readStock f5-7": { calls: [], routes: [] },
      // Requested through its route by one test; called through its handler by another, which
      // requests the route too and is named only as calling it.
      "src/service.ts: readPrice f8-10": {
        calls: ["test/both.test.ts"],
        routes: ["test/price.test.ts"],
      },
    },
    JSON.stringify(data.runBy),
  );
  // The type changes alone: counted, not listed.
  assert.equal(data.runBy.typeOnly, 1);
  assert.equal(data.runBy.truncated, false);
});

test("what the tests chosen from it leave unrun is what untested names for them", async () => {
  const root = await changed();
  const { runBy } = await check(root);
  for (const given of [
    ["test/service.test.ts"],
    ["test/helper.test.ts"],
    ["test/uses-shared.test.ts"],
    ["test/items.test.ts"],
    ["test/health.test.ts"],
    ["test/items.test.ts", "test/service.test.ts"],
    ["test/price.test.ts"],
    ["test/both.test.ts"],
  ]) {
    const chosen = new Set(given);
    const runs = (files: readonly string[]) => files.some((file) => chosen.has(file));
    const { untested } = await check(root, given);
    assert.ok(untested, String(given));
    assert.deepEqual(
      runBy.changed.filter((each) => !runs(each.calls) && !runs(each.routes)).map(label),
      untested.changed,
      String(given),
    );
    assert.deepEqual(
      runBy.changed.filter((each) => !runs(each.calls) && runs(each.routes)).map(label),
      untested.throughRoutes,
      String(given),
    );
    assert.equal(runBy.typeOnly, untested.typeOnly);
  }
});

const label = ({ declaration }: { declaration: string }) => declaration;
const rankOf = (data: MapChangesData, file: string) =>
  data.tests.find((each) => each.path === file)?.rank ?? Number.POSITIVE_INFINITY;
