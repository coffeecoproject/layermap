import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import type { CodeIndexStore } from "../src/code-index-store";
import type { LayerMap } from "../src/layermap";
import type { MapChangesData } from "../src/project-map-changes";
import type { MapObject, MapRelation } from "../src/project-map-types";
import { openMap, project, signal } from "./support";

// Two modules whose migrations each create an orders table, as modules with a schema of their own
// do; code of one module running SQL against its tables, with constants, a dynamic part, a view, a
// function and a trigger; and a route whose handler runs SQL itself. A ${...} placeholder is split
// so it stays text here.
const $ = "$";
const FILES = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
  "src/modules/sales/migrations/20260101000000_sales.sql": `-- 订单
create table orders (
  id serial primary key,
  status text not null,
  amount numeric(12, 2) not null,
  note text
);
create table order_line (id serial primary key, order_id integer not null, status text);
create view open_orders as select id from orders where status = 'open';
create function sales_api.close_order(of_order integer) returns void
language sql security definer set search_path = sales, pg_temp
as $$ update orders set status = 'closed' where id = of_order $$;
`,
  "src/modules/sales/migrations/20260102000000_sales_paid.sql": `alter table orders add column paid_on date, drop column note;
alter table orders rename column amount to total;
create trigger orders_audit after update on orders for each row execute function audit();
`,
  "src/modules/stock/migrations/20260101000000_stock.sql":
    "create table orders (id serial primary key, item text not null);\n",
  "src/db.ts": `export type Db = { query(sql: string, values?: unknown[]): Promise<unknown> };
export const TODAY = "(now() at time zone 'Asia/Shanghai')::date";
`,
  "src/modules/sales/store.ts": `import { type Db, TODAY } from "../../db";

const COLUMNS = "id, status, total";

export async function settle(db: Db, id: number) {
  await db.query(\`update orders set status = 'paid', paid_on = ${$}{TODAY} where id = $1\`, [id]);
}

export async function report(db: Db) {
  return db.query(\`select ${$}{COLUMNS} from orders where status = 'paid'\`);
}

export async function lines(db: Db, id: number) {
  return db.query(
    "select o.total, status from orders o join order_line l on l.order_id = o.id where o.id = $1",
    [id],
  );
}

export async function anyTable(db: Db, table: string) {
  return db.query(\`delete from ${$}{table} where id = $1\`, [1]);
}

export async function open(db: Db) {
  await db.query("select sales_api.close_order($1)", [1]);
  return db.query("select id from open_orders");
}

export async function missing(db: Db) {
  return db.query("select o.amount from orders o");
}

export function notSql(db: Db) {
  return db.query("orders");
}
`,
  "src/modules/stock/store.ts": `import type { Db } from "../../db";

export async function items(db: Db) {
  return db.query("select item from orders");
}
`,
  "src/app.ts": `import type { Db } from "./db";
import { report } from "./modules/sales/store";

type App = { get(path: string, handler: () => Promise<unknown>): void };

export function routes(app: App, db: Db) {
  app.get("/reports", async () => report(db));
  // Outside both modules, orders may be either one's table.
  app.get("/orders/:id", async () => db.query("select status from orders where id = $1", [1]));
}
`,
  "src/modules/sales/routes.ts": `import type { Db } from "../../db";

type App = { get(path: string, handler: () => Promise<unknown>): void };

export function salesRoutes(app: App, db: Db) {
  app.get("/orders/:id/status", async () =>
    db.query("select status from orders where id = $1", [1]),
  );
}
`,
};

type Built = Readonly<{
  map: LayerMap;
  objects: (kind: MapObject["kind"]) => MapObject[];
  from: (name: string) => MapRelation[];
  /** The reads and writes of SQL run in a file. */
  at: (path: string) => MapRelation[];
}>;

async function built(t: { after: (fn: () => void) => void }): Promise<Built> {
  const { root } = await project(FILES);
  const map = await openMap(root);
  t.after(() => map.close());
  const version = await map.refresh(signal());
  const { database } = (map as unknown as { store: CodeIndexStore }).store;
  const objects = (kind: MapObject["kind"]) =>
    database
      .prepare("SELECT object_json FROM project_map_objects WHERE version_ref = ? AND kind = ?")
      .all(version, kind)
      .map((row) => JSON.parse(String(row.object_json)) as MapObject);
  const from = (name: string) =>
    database
      .prepare(`SELECT relation.relation_json FROM project_map_relations relation
        JOIN project_map_objects object
          ON object.version_ref = relation.version_ref AND object.entity_ref = relation.from_ref
        WHERE relation.version_ref = ? AND object.name = ?
          AND json_extract(relation.relation_json, '$.kind') IN ('READS', 'WRITES')`)
      .all(version, name)
      .map((row) => JSON.parse(String(row.relation_json)) as MapRelation);
  const at = (path: string) =>
    database
      .prepare(`SELECT relation_json FROM project_map_relations WHERE version_ref = ? AND path = ?
          AND json_extract(relation_json, '$.kind') IN ('READS', 'WRITES')`)
      .all(version, path)
      .map((row) => JSON.parse(String(row.relation_json)) as MapRelation);
  return { map, objects, from, at };
}

const said = (relations: readonly MapRelation[]) =>
  relations
    .map(
      (relation) =>
        `${relation.kind} ${relation.target}${relation.unresolvedReason ? ` (${relation.unresolvedReason})` : ""}`,
    )
    .sort();

test("the migrations' tables and columns are mapped as they are once all have run", async (t) => {
  const { objects } = await built(t);
  const where = (object: MapObject) => `${object.anchor.path}:${object.anchor.startLine}`;
  assert.deepEqual(objects("TABLE").map(where).sort(), [
    "src/modules/sales/migrations/20260101000000_sales.sql:2",
    "src/modules/sales/migrations/20260101000000_sales.sql:8",
    "src/modules/stock/migrations/20260101000000_stock.sql:1",
  ]);
  const columns = objects("COLUMN").map((object) => `${object.name} ${where(object)}`);
  for (const column of [
    "status src/modules/sales/migrations/20260101000000_sales.sql:4",
    // Added in a later migration, renamed in another: it is where it got its name.
    "paid_on src/modules/sales/migrations/20260102000000_sales_paid.sql:1",
    "total src/modules/sales/migrations/20260102000000_sales_paid.sql:2",
  ])
    assert.ok(columns.includes(column), columns.join("\n"));
  for (const gone of ["note", "amount"])
    assert.ok(!columns.some((column) => column.startsWith(`${gone} src/modules/sales`)), gone);
});

test("SQL the code runs reads and writes the columns of its own module's table, constants and all", async (t) => {
  const { from, objects } = await built(t);
  const status = objects("COLUMN").find(
    (column) =>
      column.name === "status" &&
      column.anchor.path.includes("/sales/") &&
      column.anchor.startLine === 4,
  );
  const settle = from("settle");
  assert.deepEqual(said(settle), [
    "READS orders.id",
    "WRITES orders",
    "WRITES orders.paid_on",
    "WRITES orders.status",
    "WRITES trigger orders_audit on orders (DATABASE_OBJECT_NOT_FOLLOWED)",
  ]);
  assert.equal(settle.find((relation) => relation.target === "orders.status")?.to, status?.id);
  assert.deepEqual(said(from("report")), [
    "READS orders",
    "READS orders.id",
    "READS orders.status",
    "READS orders.total",
  ]);
  // A name both tables of the join have is said to be ambiguous, not given to one of them.
  assert.deepEqual(said(from("lines")), [
    "READS order_line",
    "READS order_line.order_id",
    "READS orders",
    "READS orders.id",
    "READS orders.total",
    "READS status (orders or order_line) (DATA_AMBIGUOUS)",
  ]);
  // The other module's orders table is the one its code means.
  const items = from("items");
  assert.deepEqual(said(items), ["READS orders", "READS orders.item"]);
  assert.ok(items.every((relation) => relation.to !== status?.id));
});

test("what the map does not work out of the SQL is said, not guessed", async (t) => {
  const { from, at } = await built(t);
  assert.deepEqual(said(from("anyTable")), [
    "WRITES SQL with parts the map does not work out (SQL_DYNAMIC)",
  ]);
  assert.deepEqual(said(from("open")), [
    "READS function sales_api.close_order (DATABASE_OBJECT_NOT_FOLLOWED)",
    "READS view open_orders (DATABASE_OBJECT_NOT_FOLLOWED)",
  ]);
  assert.deepEqual(said(from("missing")), [
    "READS orders",
    "READS orders.amount (DATA_NOT_IN_SCHEMA)",
  ]);
  assert.deepEqual(said(at("src/app.ts")), ["READS orders (DATA_AMBIGUOUS)"]);
  // A string that is no SQL statement is not read as one.
  assert.deepEqual(said(from("notSql")), []);
});

test("a column's readers and writers are explored up to the routes above them", async (t) => {
  const { map } = await built(t);
  const page = await map.explore(
    {
      path: "src/modules/sales/migrations/20260101000000_sales.sql",
      name: "orders.status",
      direction: "INCOMING",
      depth: 3,
    },
    signal(),
  );
  const text = JSON.stringify(page);
  for (const expected of [
    // What the SQL spells out of the column: the state written, and the one compared with.
    'written "paid" by src/modules/sales/store.ts: settle',
    'read (compared with "paid") by src/modules/sales/store.ts: report',
    "read by src/modules/sales/routes.ts: salesRoutes",
    // SQL a route's handler runs itself carries its route, as a call there does.
    '"GET /orders/:id/status"',
    '"GET /reports"',
  ])
    assert.ok(text.includes(expected.replaceAll('"', '\\"')), `${expected}\n${text}`);
});

test("a later build links the code's SQL to the columns as the changed migrations or code leave them", async (t) => {
  const { root, write } = await project(FILES);
  const map = await openMap(root);
  t.after(() => map.close());
  await map.refresh(signal());
  const { database } = (map as unknown as { store: CodeIndexStore }).store;
  const targets = (version: string) =>
    database
      .prepare(`SELECT relation.relation_json FROM project_map_relations relation
        JOIN project_map_objects object
          ON object.version_ref = relation.version_ref AND object.entity_ref = relation.from_ref
        WHERE relation.version_ref = ? AND object.name = 'report'
          AND json_extract(relation.relation_json, '$.kind') = 'READS'`)
      .all(version)
      .map((row) => {
        const relation = JSON.parse(String(row.relation_json)) as MapRelation;
        return `${relation.target}${relation.to ? "" : ` (${relation.unresolvedReason})`}`;
      })
      .sort();
  // A migration renames a column the code reads: the code's SQL now names one there is not.
  await write(
    "src/modules/sales/migrations/20260103000000_sales_total.sql",
    "alter table orders rename column total to gross;\n",
  );
  assert.deepEqual(targets(await map.refresh(signal())), [
    "orders",
    "orders.id",
    "orders.status",
    "orders.total (DATA_NOT_IN_SCHEMA)",
  ]);
  // The code follows: its SQL names the column again, the migrations unchanged.
  await write(
    "src/modules/sales/store.ts",
    (FILES["src/modules/sales/store.ts"] as string).replace(
      '"id, status, total"',
      '"id, status, gross"',
    ),
  );
  assert.deepEqual(targets(await map.refresh(signal())), [
    "orders",
    "orders.gross",
    "orders.id",
    "orders.status",
  ]);
});

const run = promisify(execFile);

// The fixture committed, with a test calling report, and a check of the changes made after.
async function checked(t: { after: (fn: () => void) => void }) {
  const { root, write } = await project({
    ...FILES,
    "tsconfig.json": JSON.stringify({
      compilerOptions: { strict: true },
      include: ["src", "test"],
    }),
    "test/report.test.ts": `import { report } from "../src/modules/sales/store";
import type { Db } from "../src/db";

export async function reportsPaid(db: Db) {
  return report(db);
}
`,
    // A test of the module reading the column with SQL of its own, importing none of its code.
    "src/modules/sales/queries/status.test.ts": `import type { Db } from "../../../db";

export async function statusOf(db: Db) {
  return db.query("select status from orders where id = $1", [1]);
}
`,
  });
  await run("git", ["add", "-A"], { cwd: root });
  await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"], {
    cwd: root,
  });
  const map = await openMap(root);
  t.after(() => map.close());
  const check = async () => {
    const { text } = await map.checkChanges({}, signal());
    const data = JSON.parse((await map.checkChanges({ format: "json" }, signal())).text);
    return { text, data: data as MapChangesData };
  };
  return { write, check };
}

test("a change writing a column reaches the code reading it, and the entry points and tests above that code", async (t) => {
  const { write, check } = await checked(t);
  await write(
    "src/modules/sales/store.ts",
    (FILES["src/modules/sales/store.ts"] as string).replace(
      "status = 'paid', paid_on",
      "status = 'settled', paid_on",
    ),
  );
  const { text, data } = await check();
  const columns = Object.fromEntries(data.data.columns.map((item) => [item.column, item]));
  assert.deepEqual(columns["src/modules/sales: orders.status"], {
    column: "src/modules/sales: orders.status",
    at: ["src/modules/sales/store.ts:6"],
    users: [
      "src/modules/sales/queries/status.test.ts: statusOf",
      "src/modules/sales/routes.ts: salesRoutes",
      "src/modules/sales/store.ts: report",
    ],
    // Every test running a reader, the change's related test/report.test.ts among them, which
    // `data.tests` leaves out: a program choosing tests can tell whether its choice reads the column.
    runBy: ["test/report.test.ts", "src/modules/sales/queries/status.test.ts"],
    // The state the change writes, which no reader compares the column with.
    values: ["settled"],
    comparing: [],
  });
  assert.deepEqual(columns["src/modules/sales: orders.paid_on"]?.users, []);
  // The other module's orders table is not the one written.
  assert.ok(!data.data.columns.some((item) => item.column.startsWith("src/modules/stock")));
  const entries = Object.fromEntries(data.data.entries.map((entry) => [entry.label, entry]));
  assert.deepEqual(entries["GET /reports"]?.columns, ["src/modules/sales: orders.status"]);
  assert.deepEqual(entries["GET /orders/:id/status"]?.columns, [
    "src/modules/sales: orders.status",
  ]);
  // The change itself reaches no route: they are reached through the data alone. A test the
  // change relates already is not listed again; one running code that reads the column is.
  assert.ok(data.tests.some((test) => test.path === "test/report.test.ts"));
  assert.deepEqual(data.data.tests, [
    {
      path: "src/modules/sales/queries/status.test.ts",
      names: ["statusOf"],
      why: "reads src/modules/sales: orders.status",
    },
  ]);
  // What the statement writes that the map does not follow is said.
  assert.ok(
    data.checkByHand.some((note) =>
      note.includes("writes trigger orders_audit on orders (DATABASE_OBJECT_NOT_FOLLOWED)"),
    ),
    data.checkByHand.join("\n"),
  );
  for (const expected of [
    "DATA THE CHANGE WRITES",
    'src/modules/sales: orders.status at src/modules/sales/store.ts:6 writes "settled" ← src/modules/sales/queries/status.test.ts: statusOf, src/modules/sales/routes.ts: salesRoutes, src/modules/sales/store.ts: report',
    "ENTRY POINTS READING THAT DATA",
    '"GET /reports" → report (registered at src/app.ts:7) — reads src/modules/sales: orders.status',
    "TESTS OF CODE READING THAT DATA",
  ])
    assert.ok(text.includes(expected), `${expected}\n${text}`);
});

test("a change writing a state names the readers comparing the column with that state", async (t) => {
  const { write, check } = await checked(t);
  await write(
    "src/modules/sales/store.ts",
    (FILES["src/modules/sales/store.ts"] as string).replace(
      "where id = $1`, [id]);",
      "where id = $1 and status <> 'paid'`, [id]);",
    ),
  );
  const { text, data } = await check();
  const status = data.data.columns.find(
    (item) => item.column === "src/modules/sales: orders.status",
  );
  assert.deepEqual(status?.values, ["paid"]);
  assert.deepEqual(status?.comparing, ["src/modules/sales/store.ts: report"]);
  // Columns written with a value the SQL does not spell out carry none.
  const paid = data.data.columns.find(
    (item) => item.column === "src/modules/sales: orders.paid_on",
  );
  assert.equal(paid?.values, undefined);
  const line =
    'src/modules/sales: orders.status at src/modules/sales/store.ts:6 writes "paid" ← src/modules/sales/queries/status.test.ts: statusOf, src/modules/sales/routes.ts: salesRoutes, src/modules/sales/store.ts: report; comparing it with that value: src/modules/sales/store.ts: report';
  assert.ok(text.includes(line), `${line}\n${text}`);
});

test("assignments to the code's own state are not data the change writes", async (t) => {
  const { write, check } = await checked(t);
  await write(
    "src/modules/sales/store.ts",
    (FILES["src/modules/sales/store.ts"] as string)
      .replace(
        'const COLUMNS = "id, status, total";',
        'const COLUMNS = "id, status, total";\nexport const settled = { last: 0 };\nlet count = 0;',
      )
      .replace(
        "export async function settle(db: Db, id: number) {",
        "export async function settle(db: Db, id: number) {\n  settled.last = id;\n  count += 1;\n  (db as { seen?: number }).seen = count;",
      ),
  );
  const { text, data } = await check();
  // A field, a variable and a property of no known declaration, written on the changed lines: none
  // is a column, and no SQL wrote them.
  assert.deepEqual(data.data.columns, []);
  assert.ok(!text.includes("DATA THE CHANGE WRITES"), text);
  assert.ok(
    !data.checkByHand.some((note) => note.includes("the SQL at")),
    data.checkByHand.join("\n"),
  );
});

test("a changed migration reaches the code using the columns it alters, and still naming one it renames", async (t) => {
  const { write, check } = await checked(t);
  await write(
    "src/modules/sales/migrations/20260103000000_sales_total.sql",
    "alter table orders rename column total to gross;\nupdate orders set status = 'open' where status is null;\n",
  );
  const { data } = await check();
  const columns = Object.fromEntries(data.data.columns.map((item) => [item.column, item]));
  const site = "src/modules/sales/migrations/20260103000000_sales_total.sql:1";
  assert.deepEqual(columns["src/modules/sales: orders.total"], {
    column: "src/modules/sales: orders.total",
    at: [site],
    users: ["src/modules/sales/store.ts: lines", "src/modules/sales/store.ts: report"],
    runBy: ["test/report.test.ts"],
    gone: true,
  });
  assert.deepEqual(columns["src/modules/sales: orders.gross"], {
    column: "src/modules/sales: orders.gross",
    at: [site],
    users: [],
    runBy: [],
  });
  assert.deepEqual(data.data.entries.find((entry) => entry.label === "GET /reports")?.columns, [
    "src/modules/sales: orders.total",
  ]);
  // A statement changing the data some other way is named; the migration stays unmapped too.
  assert.ok(
    data.checkByHand.some((note) =>
      note.startsWith(
        "1 changed statement of src/modules/sales/migrations/20260103000000_sales_total.sql (update)",
      ),
    ),
    data.checkByHand.join("\n"),
  );
  assert.ok(data.unmapped.some((file) => file.path.endsWith("20260103000000_sales_total.sql")));
});
