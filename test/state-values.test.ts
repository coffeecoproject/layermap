import assert from "node:assert/strict";
import { test } from "node:test";
import type { CodeIndexStore } from "../src/code-index-store";
import { mapDatabase, mapSqlParser, mapSqlStatement } from "../src/project-map-sql";
import type { MapObject } from "../src/project-map-types";
import { openMap, project, signal } from "./support";

// A state column as migrations dumped by pg_dump and changed by hand leave it: a named check of
// ANY (ARRAY[...]), replaced later by an IN list that is one part of an AND, and a default.
const MIGRATIONS = {
  "src/modules/sales/migrations/20260101000000_sales.sql": `create table contract (
  id integer primary key,
  status text not null default '起草中'::text,
  kind text check (kind in ('框架', '单次')),
  constraint contract_status_check CHECK ((status = ANY (ARRAY['起草中'::text, '已签署'::text])))
);
`,
  "src/modules/sales/migrations/20260102000000_sales_withdraw.sql": `alter table contract drop constraint contract_status_check;
alter table contract add constraint contract_status_check
  check (status in ('起草中', '已签署', '已撤回') and (status <> '已撤回' or kind = '单次'));
alter table contract alter column kind set default '单次';
alter table contract rename column kind to mode;
`,
};

test("a column holds the values its migrations' last check spells out, and its default", async () => {
  await mapSqlParser();
  const columns = Object.fromEntries(
    [...(mapDatabase(MIGRATIONS).tables[0]?.columns.values() ?? [])].map((column) => [
      column.name,
      { values: column.values, default: column.default },
    ]),
  );
  assert.deepEqual(columns, {
    id: { values: undefined, default: undefined },
    status: { values: ["起草中", "已签署", "已撤回"], default: "起草中" },
    // A column-level check and a default set later follow the column's new name.
    mode: { values: ["框架", "单次"], default: "单次" },
  });
  // A dropped check limits nothing, and a check spelling no list of values is none.
  const dropped = mapDatabase({
    ...MIGRATIONS,
    "src/modules/sales/migrations/20260103000000_free.sql": `alter table contract drop constraint contract_status_check;
alter table contract add constraint contract_status_check check (status <> '');
alter table contract alter column mode drop default;
`,
  });
  const status = dropped.tables[0]?.columns.get("status");
  assert.equal(status?.values, undefined);
  assert.equal(dropped.tables[0]?.columns.get("mode")?.default, undefined);
});

test("SQL spells out the states it writes, those an update requires first, and those it compares", async () => {
  await mapSqlParser();
  const database = mapDatabase(MIGRATIONS);
  const spelled = (sql: string) =>
    mapSqlStatement(sql, database, "src/modules/sales/store.ts")
      .accesses.filter((access) => access.column)
      .map((access) => [
        access.kind,
        access.column?.name,
        access.values ?? null,
        access.computed ?? false,
      ]);
  assert.deepEqual(
    spelled(
      "update contract set status = '已签署', mode = $2 where id = $1 and status in ('起草中')",
    ),
    [
      ["WRITES", "status", ["已签署"], false],
      ["WRITES", "mode", null, true],
      ["READS", "id", null, false],
      ["READS", "status", ["起草中"], false],
    ],
  );
  // Each row of an insert, DEFAULT as the column's default, and each branch of a CASE.
  assert.deepEqual(
    spelled("insert into contract (id, status) values ($1, default), ($2, '已撤回'::text)"),
    [
      ["WRITES", "id", null, true],
      ["WRITES", "status", ["起草中", "已撤回"], false],
    ],
  );
  assert.deepEqual(
    spelled("update contract set status = case when $1 then '已签署' else '已撤回' end"),
    [["WRITES", "status", ["已签署", "已撤回"], false]],
  );
  // <> and NOT IN compare too, either way round, as = ANY and CASE column WHEN do.
  assert.deepEqual(
    spelled(
      "select case c.status when '已签署' then 1 end from contract c where '已撤回' <> c.status and mode = any(array['框架'])",
    ),
    [
      ["READS", "status", ["已签署", "已撤回"], false],
      ["READS", "mode", ["框架"], false],
    ],
  );
  // A value from a parameter or a column is not spelled out.
  assert.deepEqual(spelled("select id from contract where status = $1 or status = mode"), [
    ["READS", "id", null, false],
    ["READS", "status", null, false],
    ["READS", "mode", null, false],
  ]);
});

test("a state column's view says what it holds, and where code sets each state from which", async (t) => {
  const { root } = await project({
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
    ...MIGRATIONS,
    "src/modules/sales/store.ts": `type Db = { query(sql: string, values?: unknown[]): Promise<unknown> };

export async function sign(db: Db, id: number) {
  await db.query("update contract set status = '已签署' where id = $1 and status = '起草中'", [id]);
}

export async function withdraw(db: Db, id: number) {
  await db.query("update contract set status = '已撤回' where id = $1", [id]);
}

export async function restore(db: Db, id: number, status: string) {
  await db.query("update contract set status = $2 where id = $1", [id, status]);
}

export async function signed(db: Db) {
  return db.query("select id from contract where status = '已签署'");
}

type Status = "起草中" | "已签署" | "已撤回";

export async function decide(db: Db, id: number, pass: boolean) {
  await db.query("update contract set status = $2::text where id = $1", [id, pass ? "已签署" : "已撤回"]);
}

export async function reopen(db: Db, id: number, to: "起草中" | null) {
  await db.query("update contract set status = coalesce($2, status), mode = $3 where id = $1", [id, to, "框架"]);
}

export async function move(db: Db, id: number, to: Status) {
  await db.query("update contract set status = $2 where id = $1", [id, to]);
}

export async function void_(db: Db, id: number, to: "已撤回" | "作废") {
  await db.query("update contract set status = $2 where id = $1", [id, to]);
}

declare const sql: (text: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;

export async function tagged(id: number, pass: boolean) {
  await sql\`update contract set status = \${pass ? "已签署" : "已撤回"} where id = \${id}\`;
}

export async function spread(db: Db, id: number) {
  await db.query("update contract set status = $2 where id = $1", [...[id], "已签署" as const]);
}
`,
  });
  const map = await openMap(root);
  t.after(() => map.close());
  const version = await map.refresh(signal());
  const { database } = (map as unknown as { store: CodeIndexStore }).store;
  const column = database
    .prepare(
      "SELECT object_json FROM project_map_objects WHERE version_ref = ? AND kind = 'COLUMN' AND name = 'status'",
    )
    .all(version)
    .map((row) => JSON.parse(String(row.object_json)) as MapObject)[0];
  assert.deepEqual(
    { values: column?.values, default: column?.default },
    { values: ["起草中", "已签署", "已撤回"], default: "起草中" },
  );
  const page = await map.explore(
    {
      path: "src/modules/sales/migrations/20260101000000_sales.sql",
      name: "contract.status",
      direction: "INCOMING",
      depth: 1,
    },
    signal(),
  );
  const text = JSON.stringify(page).replaceAll('\\"', '"');
  for (const expected of [
    'contract.status column3 exported holds "起草中" | "已签署" | "已撤回" default "起草中"',
    // The state an update requires first is said with the write, not again as a read.
    'written "已签署" where it is "起草中" by src/modules/sales/store.ts: sign',
    'written "已撤回" by src/modules/sales/store.ts: withdraw',
    "written a computed value by src/modules/sales/store.ts: restore",
    'read (compared with "已签署") by src/modules/sales/store.ts: signed',
    // A parameter whose type lets it be only some of the states is written as those.
    'written "已撤回" | "已签署" (as the code\'s types allow) by src/modules/sales/store.ts: decide',
  ])
    assert.ok(text.includes(expected), `${expected}\n${text}`);
  // An sql`` template's parameters too.
  const typed = text.split("\n").find((line) => line.includes("types allow"));
  assert.ok(typed?.includes(", tagged f"), text);
  // One that may be every state, one not of them, one past a spread, and an expression of one are
  // a computed value.
  const computed = text.split("\n").find((line) => line.includes("written a computed value"));
  for (const name of ["move", "void_", "spread", "reopen"])
    assert.ok(computed?.includes(`, ${name} f`), `${name}\n${text}`);
  assert.ok(!text.includes('compared with "起草中"'), text);
});

test("code comparing a state of the rows a query gives reads the column, as the type it declares for them says", async (t) => {
  const { root } = await project({
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
    ...MIGRATIONS,
    "src/modules/sales/rows.ts": `type Db = { query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[] }> };

export type Status = "起草中" | "已签署" | "已撤回";
type Row = { id: number; status: Status; mode: string | null; label: string };
const ROW_SQL = 'select c.id, c.status::text as status, c.mode, c.id::text as label from contract c';

async function load(db: Db, id: number) {
  return (await db.query<Row>(\`\${ROW_SQL} where c.id = $1\`, [id])).rows[0];
}

export async function canSign(db: Db, id: number) {
  const row = await load(db, id);
  return row?.status === "起草中" && row.mode !== "框架";
}

// Copied into another object, the state keeps its type's name.
type View = { status: Status; title: string };
export async function view(db: Db, id: number): Promise<View> {
  const row = await load(db, id);
  return { status: row!.status, title: row!.label };
}

const OPEN = ["起草中", "已撤回"];
export function open(v: View) {
  return OPEN.includes(v.status);
}

export function describe(v: View) {
  switch (v.status) {
    case "已签署":
      return "signed";
  }
  return v.title === "x";
}

// The same strings written out again, and a property of the same name no query gives, are not it.
type Other = { status: "起草中" | "已签署" | "已撤回" };
export function other(o: Other) {
  return o.status === "已签署";
}
`,
  });
  const map = await openMap(root);
  t.after(() => map.close());
  await map.refresh(signal());
  const incoming = async (name: string, path = "20260101000000_sales") =>
    JSON.stringify(
      await map.explore(
        {
          path: `src/modules/sales/migrations/${path}.sql`,
          name,
          direction: "INCOMING",
          depth: 1,
        },
        signal(),
      ),
    ).replaceAll('\\"', '"');
  const status = await incoming("contract.status");
  for (const expected of [
    'read (compared with "起草中" in code, as a row\'s value) by src/modules/sales/rows.ts: canSign',
    'read (compared with "起草中" | "已撤回" in code, as a row\'s value) by src/modules/sales/rows.ts: open',
    'read (compared with "已签署" in code, as a row\'s value) by src/modules/sales/rows.ts: describe',
  ])
    assert.ok(status.includes(expected), `${expected}\n${status}`);
  assert.ok(!status.includes("rows.ts: other"), status);
  // A property of the declared rows needs no union of strings to be the column's.
  assert.ok(
    (await incoming("contract.mode", "20260102000000_sales_withdraw")).includes(
      'read (compared with "框架" in code, as a row\'s value) by src/modules/sales/rows.ts: canSign',
    ),
  );
  // Copied into a property of another type that no union of strings names, it is not followed.
  assert.ok(!(await incoming("contract.id")).includes("describe"));
});
