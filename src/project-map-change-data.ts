import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CodeIndexStore } from "./code-index-store";
import { overlaps } from "./project-map-change-diff";
import { type Tracer, testEntries, WEAK_TEST_RANK } from "./project-map-change-trace";
import type {
  Lines,
  MapChangedFile,
  MapChangeEntry,
  MapDataImpact,
  MapUnclear,
} from "./project-map-change-types";
import { LIST } from "./project-map-change-types";
import {
  MAP_SQL_REASONS,
  mapMigrationStatements,
  mapSqlGroup,
  mapSqlHolds,
  mapSqlNamed,
  mapSqlParser,
} from "./project-map-sql";
import {
  type MapObject,
  MapObjectSchema,
  type MapRelation,
  MapRelationSchema,
  mapRunnableTest,
  mapTestPath,
} from "./project-map-types";
import type { MapViewGraph } from "./project-map-view-graph";

// What a change does to the database the code shares: the columns the SQL on its changed lines
// writes, and those a changed migration alters, with the code reading them. That code does not
// run the change; it reads what the change leaves, so it is followed apart from the calls, and
// what the map does not work out is said.

type Written = {
  column: string;
  at: Set<string>;
  users: Set<string>;
  gone: boolean;
  // The strings the changed lines write into it, and the users comparing it with one of them.
  values: Set<string>;
  comparing: Set<string>;
};

export class MapDataChange {
  readonly unclear: MapUnclear[] = [];
  // By the column's or table's ref, or by its name where the migrations no longer have it.
  private readonly written = new Map<string, Written>();
  private tables: (MapObject & { group: string })[] | undefined;

  constructor(
    private readonly graph: MapViewGraph,
    private readonly store: CodeIndexStore,
    private readonly working: string,
  ) {}

  private where = (ref: string) => {
    const owner = this.graph.owner(ref);
    return `${this.graph.object(owner).anchor.path}: ${this.graph.qualifiedName(owner)}`;
  };

  // A column or table named with the directory whose migrations create it, as two modules' tables
  // of one name are told apart.
  private label = (ref: string) => {
    const object = this.graph.object(ref);
    const table = object.kind === "COLUMN" ? this.graph.parent(ref) : undefined;
    const name = table ? `${this.graph.object(table).name}.${object.name}` : object.name;
    return `${mapSqlGroup(object.anchor.path)}: ${name}`;
  };

  private add(key: string, column: string, site: string, users: Iterable<string>, gone = false) {
    const known = this.written.get(key) ?? {
      column,
      at: new Set(),
      users: new Set(),
      gone,
      values: new Set(),
      comparing: new Set(),
    };
    known.at.add(site);
    for (const user of users) known.users.add(user);
    this.written.set(key, known);
    return known;
  }

  // The strings a write spells out, and the code comparing the column with one of them.
  private spelled(known: Written, ref: string, values: readonly string[] | undefined) {
    if (!values?.length) return;
    for (const value of values) known.values.add(value);
    for (const relation of this.graph.relationsTo([ref]))
      if (relation.kind === "READS" && relation.values?.some((value) => values.includes(value)))
        known.comparing.add(relation.from);
  }

  // A write of the database: SQL's, of a table or column, or one SQL's the map does not work out.
  // Code assigning a field or variable writes no data the database keeps.
  private writesData(relation: MapRelation) {
    if (relation.kind !== "WRITES") return false;
    return relation.to === undefined
      ? SQL_REASONS.has(relation.unresolvedReason ?? "")
      : DATA.has(this.graph.object(relation.to).kind);
  }

  private using(ref: string, kinds: ReadonlySet<MapRelation["kind"]>) {
    return this.graph
      .relationsTo([ref])
      .filter((relation) => kinds.has(relation.kind))
      .map((relation) => relation.from);
  }

  /**
   * The SQL on a file's changed lines: each statement writing columns writes those, one writing
   * a table alone (a delete) its rows, which every query of the table reads. What a statement
   * writes that the map does not work out is said.
   */
  code(objects: readonly MapObject[], lines: Lines) {
    const sites = new Map<string, MapRelation[]>();
    for (const relation of this.graph.relationsFrom(objects.map((object) => object.id)))
      if (
        this.writesData(relation) &&
        overlaps(lines, relation.anchor.startLine, relation.anchor.endLine)
      ) {
        const key = `${relation.anchor.path}:${relation.anchor.startLine}:${relation.anchor.start}`;
        sites.set(key, [...(sites.get(key) ?? []), relation]);
      }
    for (const relations of sites.values()) {
      const [first] = relations as [MapRelation];
      const site = `${first.anchor.path}:${first.anchor.startLine}`;
      const known = relations.filter((relation) => relation.to !== undefined);
      const columns = known.filter(
        (relation) => this.graph.object(relation.to as string).kind === "COLUMN",
      );
      for (const relation of columns.length ? columns : known) {
        const ref = relation.to as string;
        this.spelled(
          this.add(ref, this.label(ref), site, this.using(ref, READS)),
          ref,
          relation.values,
        );
      }
      for (const relation of relations)
        if (relation.to === undefined) {
          const subject = `${site} (${relation.target})`;
          this.unclear.push({
            text: `the SQL at ${site} writes ${relation.target} (${relation.unresolvedReason}), so the code reading what it writes is not followed`,
            group: { kind: "DATA", subject },
          });
        }
    }
  }

  /**
   * A changed migration's statements on the changed lines: the code using the tables and columns
   * each alters, or still naming those it renames or drops. Statements altering the data in other
   * ways (an update, an index, a function) are named, not followed.
   */
  async migration(project: string | undefined, file: MapChangedFile) {
    const removedOnly = file.lines.every(([from, to]) => from > to);
    if (file.status === "DELETED" || removedOnly || project === undefined) {
      if (file.lines.length || file.status === "DELETED")
        this.unclear.push({
          text: `what the diff removed from ${file.path} is not followed to the code using the tables and columns it altered`,
        });
      if (file.status === "DELETED" || project === undefined) return;
    }
    const text = await readFile(path.join(project, file.path), "utf8").catch(() => undefined);
    await mapSqlParser();
    const statements = text === undefined ? undefined : mapMigrationStatements(text);
    if (!statements) {
      this.unclear.push({
        text: `${file.path} does not parse as Postgres SQL, so the code using what it alters is not followed`,
      });
      return;
    }
    const group = mapSqlGroup(file.path);
    const unfollowed: string[] = [];
    for (const statement of statements) {
      if (!overlaps(file.lines, statement.startLine, statement.endLine)) continue;
      const site = `${file.path}:${statement.startLine}`;
      if (statement.unfollowed) unfollowed.push(statement.unfollowed);
      for (const { table, columns } of statement.changes) {
        const found = mapSqlNamed(
          this.groupTables().filter((object) => object.group === group),
          table,
        );
        const object = found.length === 1 ? found[0] : undefined;
        if (!object) {
          if (!found.length) this.gone(group, table, site);
          continue;
        }
        if (!columns.length) {
          this.add(object.id, this.label(object.id), site, this.using(object.id, USES));
          continue;
        }
        const children = new Map(
          this.graph
            .children(object.id)
            .map((ref) => this.graph.object(ref))
            .filter((child) => child.kind === "COLUMN")
            .map((child) => [child.name, child.id]),
        );
        for (const column of columns) {
          const ref = children.get(column);
          if (ref) this.add(ref, this.label(ref), site, this.using(ref, USES));
          else this.gone(group, `${object.name}.${column}`, site);
        }
      }
    }
    if (unfollowed.length) {
      const kinds = [...new Set(unfollowed)];
      this.unclear.push({
        text: `${unfollowed.length} changed statement${unfollowed.length === 1 ? "" : "s"} of ${file.path} (${kinds.slice(0, LIST.names).join(", ")}${kinds.length > LIST.names ? ", …" : ""}) ${unfollowed.length === 1 ? "is" : "are"} not followed to the code using what ${unfollowed.length === 1 ? "it changes" : "they change"}`,
      });
    }
  }

  // A table or column the migrations no longer have: the code of their directory still naming it.
  private gone(group: string, name: string, site: string) {
    const users = this.store.database
      .prepare(`SELECT relation_json FROM project_map_relations WHERE version_ref = ?
          AND json_extract(relation_json, '$.unresolvedReason') = 'DATA_NOT_IN_SCHEMA'
          AND json_extract(relation_json, '$.target') = ?`)
      .all(this.working, name)
      .map((row) => MapRelationSchema.parse(JSON.parse(String(row.relation_json))))
      .filter((relation) => mapSqlHolds(group, relation.anchor.path))
      .map((relation) => relation.from);
    this.add(`${group}\u0000${name}`, `${group}: ${name}`, site, users, true);
  }

  private groupTables() {
    this.tables ??= this.store.database
      .prepare(
        "SELECT object_json FROM project_map_objects WHERE version_ref = ? AND kind = 'TABLE'",
      )
      .all(this.working)
      .map((row) => {
        const object = MapObjectSchema.parse(JSON.parse(String(row.object_json)));
        return { ...object, group: mapSqlGroup(object.anchor.path) };
      });
    return this.tables;
  }

  /**
   * The code using what the change writes that the calls do not reach already, by the declaration
   * running its SQL, with the columns it uses; code of tests apart, as it runs no entry point.
   */
  users(trace: Tracer) {
    const code = new Map<string, Set<string>>();
    const tests = new Map<string, Set<string>>();
    for (const { column, users } of this.written.values())
      for (const user of users) {
        if (trace.reached.has(user) || trace.reached.has(this.graph.owner(user))) continue;
        const into = mapTestPath(this.graph.object(user).anchor.path) ? tests : code;
        into.set(user, (into.get(user) ?? new Set()).add(column));
      }
    return { code, tests };
  }

  /** The impact as reported, from the trace of the users' callers. */
  report(
    trace: Tracer,
    readers: Tracer,
    users: ReturnType<MapDataChange["users"]>,
    running: ReadonlyMap<string, ReadonlySet<string>>,
  ): MapDataImpact {
    const rank = (file: string) => readers.tests.get(file)?.rank ?? Number.POSITIVE_INFINITY;
    // The test files running these users: through `running` for code, by their own SQL for tests'.
    const runBy = (refs: readonly string[]) =>
      [
        ...new Set(
          refs.flatMap((ref) =>
            users.tests.has(ref)
              ? testEntries(this.graph, this.graph.owner(ref))
                  .map(([file]) => file)
                  .filter(mapRunnableTest)
              : [...(running.get(ref) ?? [])],
          ),
        ),
      ].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const columns = [...this.written.values()]
      .map(({ column, at, users: all, gone, values, comparing }) => {
        const used = [...all].filter((user) => users.code.has(user) || users.tests.has(user));
        return {
          column,
          at: [...at].sort(),
          users: [...new Set(used.map(this.where))].sort(),
          runBy: runBy(used),
          ...(gone ? { gone } : {}),
          ...(values.size
            ? {
                values: [...values],
                comparing: [
                  ...new Set(used.filter((user) => comparing.has(user)).map(this.where)),
                ].sort(),
              }
            : {}),
        };
      })
      .sort((left, right) => (left.column < right.column ? -1 : 1));
    const entries: (MapChangeEntry & { columns: string[] })[] = [];
    for (const entry of readers.entries.values()) {
      if (trace.entries.has(entry.label)) continue;
      const through = new Set(
        readers.origins(entry.label).flatMap((ref) => [...(users.code.get(ref) ?? [])]),
      );
      entries.push({ ...entry, columns: [...through].sort() });
    }
    const tests = new Map<string, { names: Set<string>; why: string; rank: number }>();
    // Tests found by their text alone (a stretch of a route's path, a member name on a receiver of
    // unknown type) are weak evidence, and the code reading a column is often wide: they are left out.
    for (const [path, test] of readers.tests)
      if (!trace.tests.has(path) && test.rank < WEAK_TEST_RANK) tests.set(path, test);
    // A test's own SQL reading the column: the test runs it.
    for (const [user, read] of users.tests)
      for (const [file, name] of testEntries(this.graph, this.graph.owner(user))) {
        if (trace.tests.has(file) || !mapRunnableTest(file)) continue;
        const known = tests.get(file) ?? {
          names: new Set<string>(),
          why: `reads ${[...read].join(", ")}`,
          rank: 0,
        };
        if (!name.startsWith("<")) known.names.add(name);
        tests.set(file, known);
      }
    return {
      columns,
      entries,
      tests: [...tests]
        .sort(([a, left], [b, right]) => left.rank - right.rank || (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, test]) => ({ path, names: [...test.names].sort(), why: test.why })),
      truncated: readers.truncated,
    };
  }
}

const READS = new Set<MapRelation["kind"]>(["READS"]);
const USES = new Set<MapRelation["kind"]>(["READS", "WRITES"]);
const DATA = new Set<MapObject["kind"]>(["TABLE", "COLUMN"]);
const SQL_REASONS = new Set<string>(MAP_SQL_REASONS);
