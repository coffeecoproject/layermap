import path from "node:path";
import { loadModule, parseSync } from "libpg-query";
import { digestValue } from "./digest";
import { utf16Offsets } from "./project-map-facts";
import {
  MAP_SQL_UNKNOWN,
  MAP_VALUE_LENGTH,
  MAP_VALUES,
  type MapAnalysis,
  type MapGap,
  type MapNote,
  type MapRelation,
} from "./project-map-types";

// The tables and columns a project's migrations create, and what the SQL its code runs reads and
// writes of them, by Postgres's own parser. Facts only: which declaration names which column.
// Where the text, a table or a column is not worked out, that is said, never guessed.

type Ast = Readonly<Record<string, unknown>>;

let loaded: Promise<void> | undefined;
/** Loads the Postgres parser, once per process. */
export const mapSqlParser = () => {
  loaded ??= loadModule();
  return loaded;
};

/** A UTF-16 span of a migration file. */
export type MapSqlSpan = Readonly<{ path: string; start: number; end: number }>;
/**
 * `values`: those a check of the migrations lets it hold (`column IN (...)`, `column = ANY
 * (ARRAY[...])`, alone or as a part of an AND); `default`: the string its default spells out.
 */
export type MapSqlColumn = Readonly<{
  name: string;
  ref: string;
  span: MapSqlSpan;
  values?: readonly string[];
  default?: string;
}>;
export type MapSqlTable = Readonly<{
  /** As the migrations name it: schema.table where they give a schema other than public. */
  name: string;
  /** The directory the migrations creating it are of: the one holding a migrations directory. */
  group: string;
  ref: string;
  span: MapSqlSpan;
  columns: ReadonlyMap<string, MapSqlColumn>;
  /** The triggers on it, which run what the map does not follow when the table is written. */
  triggers: readonly string[];
}>;
/** Views and functions: what they read and write is not followed. */
export type MapSqlRoutine = Readonly<{ kind: "VIEW" | "FUNCTION"; name: string; group: string }>;
export type MapDatabase = Readonly<{
  tables: readonly MapSqlTable[];
  routines: readonly MapSqlRoutine[];
  gaps: readonly MapGap[];
  /** The migration files read, in the order they ran. */
  files: readonly string[];
}>;

/** A file's text as Postgres parses it, or undefined where it does not. */
function parsed(text: string) {
  try {
    return parseSync(text) as unknown as { stmts?: readonly Ast[] };
  } catch {
    return undefined;
  }
}

const node = (value: unknown, type: string) =>
  value && typeof value === "object" ? ((value as Ast)[type] as Ast | undefined) : undefined;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown) => {
  const found = node(value, "String")?.sval;
  return typeof found === "string" ? found : undefined;
};
const names = (value: unknown) => list(value).map(text);
// A relation's name as the migrations key it: public is the schema every unqualified name means.
const relationName = (relation: Ast | undefined) => {
  const relname = relation?.relname;
  if (typeof relname !== "string") return undefined;
  const schema = relation?.schemaname;
  return typeof schema === "string" && schema !== "public" ? `${schema}.${relname}` : relname;
};
const dottedName = (parts: readonly (string | undefined)[]) =>
  parts.every((part) => part !== undefined)
    ? parts.filter((part) => part !== "public" || parts.length === 1).join(".")
    : undefined;

/**
 * The directory a migration file's tables belong to: the one holding its migrations directory
 * (a module's), else its own. Code in that directory means its tables where another directory's
 * migrations create a table of the same name.
 */
export const mapSqlGroup = (file: string) => {
  const directory = path.posix.dirname(file);
  return /^migrations?$/iu.test(path.posix.basename(directory))
    ? path.posix.dirname(directory)
    : directory;
};

/** Whether a file is in a migrations directory's group. */
export const mapSqlHolds = (group: string, file: string) =>
  group === "." || file.startsWith(`${group}/`);
const depth = (group: string) => (group === "." ? 0 : group.split("/").length);

/**
 * The one of the objects of a name a file means: the only one, else the one of the directory
 * closest around the file. AMBIGUOUS where neither tells.
 */
function nearest<T extends Readonly<{ group: string }>>(
  candidates: readonly T[],
  file: string,
): T | "AMBIGUOUS" | undefined {
  if (candidates.length <= 1) return candidates[0];
  let best: T | undefined;
  let tied = false;
  for (const candidate of candidates) {
    if (!mapSqlHolds(candidate.group, file)) continue;
    if (!best || depth(candidate.group) > depth(best.group)) {
      best = candidate;
      tied = false;
    } else if (depth(candidate.group) === depth(best.group)) tied = true;
  }
  return best && !tied ? best : "AMBIGUOUS";
}

// A directory's name as a schema is named for it: adminAccess and admin-access as admin_access.
const schemaOf = (group: string) =>
  path.posix
    .basename(group)
    .replace(/(?<=[a-z0-9])(?=[A-Z])/gu, "_")
    .replace(/[^A-Za-z0-9_]/gu, "_")
    .toLowerCase();

/**
 * The objects of a name: those keyed so; else, for a name without a schema, any schema's; and for
 * one with a schema, those its migrations create without one in a directory named as the schema
 * is, where migrations run in a schema of their module's.
 */
function named<T extends Readonly<{ name: string; group: string }>>(
  objects: readonly T[],
  name: string,
) {
  const exact = objects.filter((object) => object.name === name);
  if (exact.length) return exact;
  const dot = name.lastIndexOf(".");
  if (dot < 0) return objects.filter((object) => object.name.endsWith(`.${name}`));
  const schema = name.slice(0, dot);
  const bare = name.slice(dot + 1);
  return objects.filter((object) => object.name === bare && schemaOf(object.group) === schema);
}

type Table = {
  name: string;
  group: string;
  span: MapSqlSpan;
  columns: Map<string, MapSqlSpan>;
  triggers: string[];
  // By column: the values a check lets it hold, with the check's name; and its default.
  checks: Map<string, { name: string; values: readonly string[] }>;
  defaults: Map<string, string>;
};

/**
 * The columns a check limits to values it spells out, with those values: `column IN (...)` or
 * `column = ANY (ARRAY[...])`, the check itself or one part of an AND.
 */
function checked(expression: unknown): [string, readonly string[]][] {
  const both = node(expression, "BoolExpr");
  if (both?.boolop === "AND_EXPR") return list(both.args).flatMap(checked);
  const test = node(expression, "A_Expr");
  const column = names(node(test?.lexpr, "ColumnRef")?.fields);
  if (!test || column.length !== 1 || text(list(test.name)[0]) !== "=") return [];
  const values =
    test.kind === "AEXPR_IN"
      ? mapSqlConstants(node(test.rexpr, "List")?.items)
      : test.kind === "AEXPR_OP_ANY"
        ? mapSqlConstants(node(test.rexpr, "A_ArrayExpr")?.elements)
        : undefined;
  return values?.length && column[0] !== undefined ? [[column[0], values]] : [];
}

/** A table's check, as the column it limits: the values, under the name Postgres gives it. */
function addCheck(table: Table, constraint: Ast | undefined, column?: string) {
  if (constraint?.contype === "CONSTR_DEFAULT" && column !== undefined) {
    const spelled = mapSqlConstants(constraint.raw_expr);
    if (spelled?.length === 1) table.defaults.set(column, spelled[0] as string);
    else table.defaults.delete(column);
    return;
  }
  if (constraint?.contype !== "CONSTR_CHECK") return;
  const limits = checked(constraint.raw_expr);
  for (const [name, values] of limits) {
    if (column !== undefined && name !== column) continue;
    // Postgres names an unnamed check by its table and its one column.
    const given = typeof constraint.conname === "string" ? constraint.conname : undefined;
    table.checks.set(name, {
      name: given ?? `${table.name.split(".").at(-1)}_${name}_check`,
      values,
    });
  }
}

const byRun = (left: string, right: string) => {
  const a = path.posix.basename(left);
  const b = path.posix.basename(right);
  return a < b ? -1 : a > b ? 1 : left < right ? -1 : left > right ? 1 : 0;
};

/**
 * The tables, columns, views and functions the migrations leave, run in the order of their file
 * names (the timestamps they start with), whatever directory holds them.
 */
export function mapDatabase(files: Readonly<Record<string, string>>): MapDatabase {
  const tables: Table[] = [];
  const routines: { kind: "VIEW" | "FUNCTION"; name: string; group: string }[] = [];
  const gaps: MapGap[] = [];
  const read: string[] = [];
  const unfollowed = new Map<string, number>();
  const table = (name: string | undefined, file: string) => {
    if (name === undefined) return undefined;
    const found = nearest(named(tables, name), file);
    return found === "AMBIGUOUS" ? undefined : found;
  };
  for (const file of Object.keys(files).sort(byRun)) {
    const source = files[file] as string;
    const result = parsed(source);
    if (!result) {
      gaps.push({ code: "SQL_NOT_PARSED", path: file });
      continue;
    }
    read.push(file);
    const at = utf16Offsets(source);
    const bytes = Buffer.byteLength(source);
    const group = mapSqlGroup(file);
    const span = (start: number, end: number): MapSqlSpan => ({
      path: file,
      start: at(Math.min(start, bytes)),
      end: at(Math.min(end, bytes)),
    });
    for (const raw of result.stmts ?? []) {
      const start = typeof raw.stmt_location === "number" ? raw.stmt_location : 0;
      const length =
        typeof raw.stmt_len === "number" && raw.stmt_len ? raw.stmt_len : bytes - start;
      const statement = span(start, start + length);
      const stmt = raw.stmt as Ast;
      const column = (definition: Ast | undefined): [string, MapSqlSpan] | undefined => {
        const name = definition?.colname;
        if (typeof name !== "string") return undefined;
        const location = typeof definition?.location === "number" ? definition.location : start;
        return [name, span(location, location + Buffer.byteLength(name))];
      };
      const create = node(stmt, "CreateStmt");
      const alter = node(stmt, "AlterTableStmt");
      const rename = node(stmt, "RenameStmt");
      const drop = node(stmt, "DropStmt");
      if (create) {
        const name = relationName(node(create.relation, "RangeVar") ?? (create.relation as Ast));
        if (name === undefined) continue;
        const existing = tables.find((item) => item.name === name && item.group === group);
        if (existing && create.if_not_exists) continue;
        const columns = new Map<string, MapSqlSpan>();
        const made: Table = {
          name,
          group,
          span: statement,
          columns,
          triggers: [],
          checks: new Map(),
          defaults: new Map(),
        };
        for (const element of list(create.tableElts)) {
          const definition = node(element, "ColumnDef");
          const defined = column(definition);
          if (defined) columns.set(...defined);
          for (const constraint of list(definition?.constraints))
            addCheck(made, node(constraint, "Constraint"), defined?.[0]);
          addCheck(made, node(element, "Constraint"));
          const like = node(element, "TableLikeClause");
          const source = like && table(relationName(like.relation as Ast), file);
          for (const [copied] of source?.columns ?? []) columns.set(copied, statement);
        }
        for (const parent of list(create.inhRelations)) {
          const source = table(relationName(node(parent, "RangeVar")), file);
          for (const [copied] of source?.columns ?? []) columns.set(copied, statement);
        }
        if (existing) tables.splice(tables.indexOf(existing), 1);
        tables.push(made);
      } else if (alter && alter.objtype === "OBJECT_TABLE") {
        const target = table(relationName(alter.relation as Ast), file);
        if (!target) continue;
        for (const command of list(alter.cmds)) {
          const cmd = node(command, "AlterTableCmd");
          if (cmd?.subtype === "AT_AddColumn") {
            const definition = node(cmd.def, "ColumnDef");
            const defined = column(definition);
            if (defined) target.columns.set(...defined);
            for (const constraint of list(definition?.constraints))
              addCheck(target, node(constraint, "Constraint"), defined?.[0]);
          } else if (cmd?.subtype === "AT_DropColumn" && typeof cmd.name === "string") {
            target.columns.delete(cmd.name);
            target.checks.delete(cmd.name);
            target.defaults.delete(cmd.name);
          } else if (cmd?.subtype === "AT_AddConstraint")
            addCheck(target, node(cmd.def, "Constraint"));
          else if (cmd?.subtype === "AT_DropConstraint" && typeof cmd.name === "string") {
            for (const [name, check] of target.checks)
              if (check.name === cmd.name) target.checks.delete(name);
          } else if (cmd?.subtype === "AT_ColumnDefault" && typeof cmd.name === "string")
            addCheck(
              target,
              cmd.def
                ? { contype: "CONSTR_DEFAULT", raw_expr: cmd.def }
                : { contype: "CONSTR_DEFAULT" },
              cmd.name,
            );
        }
      } else if (rename) {
        const newname = rename.newname;
        if (typeof newname !== "string") continue;
        if (rename.renameType === "OBJECT_TABLE") {
          const target = table(relationName(rename.relation as Ast), file);
          if (target) {
            const schema = (rename.relation as Ast | undefined)?.schemaname;
            target.name =
              typeof schema === "string" && schema !== "public" ? `${schema}.${newname}` : newname;
          }
        } else if (rename.renameType === "OBJECT_COLUMN" && typeof rename.subname === "string") {
          const target = table(relationName(rename.relation as Ast), file);
          if (target?.columns.delete(rename.subname)) {
            target.columns.set(newname, statement);
            for (const known of [target.checks, target.defaults] as Map<string, unknown>[]) {
              const value = known.get(rename.subname);
              known.delete(rename.subname);
              if (value !== undefined) known.set(newname, value);
            }
          }
        }
      } else if (drop) {
        for (const object of list(drop.objects)) {
          const name = dottedName(names(node(object, "List")?.items));
          if (name === undefined) continue;
          if (drop.removeType === "OBJECT_TABLE") {
            const target = table(name, file);
            if (target) tables.splice(tables.indexOf(target), 1);
          } else if (drop.removeType === "OBJECT_VIEW" || drop.removeType === "OBJECT_FUNCTION") {
            const kind = drop.removeType === "OBJECT_VIEW" ? "VIEW" : "FUNCTION";
            const target = nearest(
              named(
                routines.filter((routine) => routine.kind === kind),
                name,
              ),
              file,
            );
            if (target && target !== "AMBIGUOUS") routines.splice(routines.indexOf(target), 1);
          }
        }
      } else {
        const view = node(stmt, "ViewStmt");
        const created = node(stmt, "CreateTableAsStmt");
        const routine = node(stmt, "CreateFunctionStmt");
        const trigger = node(stmt, "CreateTrigStmt");
        const name = view
          ? relationName(view.view as Ast)
          : created
            ? relationName((created.into as Ast | undefined)?.rel as Ast)
            : routine
              ? dottedName(names(routine.funcname))
              : undefined;
        if (name !== undefined && (view || created || routine)) {
          routines.push({ kind: routine ? "FUNCTION" : "VIEW", name, group });
          if (created && created.objtype === "OBJECT_TABLE")
            unfollowed.set(file, (unfollowed.get(file) ?? 0) + 1);
        }
        if (trigger) {
          const target = table(relationName(trigger.relation as Ast), file);
          if (target && typeof trigger.trigname === "string")
            target.triggers.push(trigger.trigname);
        }
      }
    }
  }
  // A table created from a query has columns the map does not work out; code reading it is
  // marked as reading a view is.
  for (const [file, count] of unfollowed)
    gaps.push({ code: "SQL_TABLE_FROM_QUERY", path: file, count });
  return {
    tables: tables.map((item) => {
      const ref = digestValue({ database: item.group, table: item.name });
      return {
        name: item.name,
        group: item.group,
        ref,
        span: item.span,
        triggers: item.triggers,
        columns: new Map(
          [...item.columns].map(([name, span]) => [
            name,
            {
              name,
              ref: digestValue({ database: item.group, table: item.name, column: name }),
              span,
              ...(item.checks.has(name) ? { values: item.checks.get(name)?.values } : {}),
              ...(item.defaults.has(name) ? { default: item.defaults.get(name) } : {}),
            },
          ]),
        ),
      };
    }),
    routines,
    gaps,
    files: read,
  };
}

/**
 * A migration's statement as a change check reads it: the 1-based lines it spans, and the tables
 * and columns it changes (`columns` empty: the table as a whole), as the migration names them;
 * `unfollowed` names a statement whose effect on the data is not worked out (an update, an index,
 * a function), by its kind.
 */
export type MapMigrationStatement = Readonly<{
  startLine: number;
  endLine: number;
  changes: readonly Readonly<{ table: string; columns: readonly string[] }>[];
  unfollowed?: string;
}>;

// What leaves the data and its shape as they are: a transaction, a setting, a comment.
const INERT = new Set(["TransactionStmt", "VariableSetStmt", "CommentStmt"]);
// The alterations of a column, which name it; the rest (constraints and the like) are the table's.
const COLUMN_COMMANDS = new Set([
  "AT_AddColumn",
  "AT_DropColumn",
  "AT_AlterColumnType",
  "AT_ColumnDefault",
  "AT_SetNotNull",
  "AT_DropNotNull",
  "AT_SetExpression",
  "AT_DropExpression",
  "AT_AddIdentity",
  "AT_DropIdentity",
]);

/** A migration file's statements, or undefined where Postgres does not parse it. */
export function mapMigrationStatements(source: string): MapMigrationStatement[] | undefined {
  const result = parsed(source);
  if (!result) return undefined;
  const at = utf16Offsets(source);
  const bytes = Buffer.byteLength(source);
  const breaks: number[] = [];
  for (let index = source.indexOf("\n"); index >= 0; index = source.indexOf("\n", index + 1))
    breaks.push(index);
  const line = (offset: number) => {
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((breaks[middle] as number) < offset) low = middle + 1;
      else high = middle;
    }
    return low + 1;
  };
  const statements: MapMigrationStatement[] = [];
  for (const raw of result.stmts ?? []) {
    const begin = typeof raw.stmt_location === "number" ? raw.stmt_location : 0;
    const length = typeof raw.stmt_len === "number" && raw.stmt_len ? raw.stmt_len : bytes - begin;
    // A statement's span starts where the one before it ended, comments and blank lines included.
    const text = source.slice(at(begin), at(Math.min(begin + length, bytes)));
    const lead = text.length - text.trimStart().length;
    const startLine = line(at(begin) + lead);
    const endLine = Math.max(startLine, line(at(Math.min(begin + length, bytes)) - 1));
    const stmt = raw.stmt as Ast;
    const [type] = Object.keys(stmt ?? {});
    if (type === undefined || INERT.has(type)) continue;
    const changes: { table: string; columns: string[] }[] = [];
    const create = node(stmt, "CreateStmt");
    const alter = node(stmt, "AlterTableStmt");
    const rename = node(stmt, "RenameStmt");
    const drop = node(stmt, "DropStmt");
    if (create) {
      const name = relationName(node(create.relation, "RangeVar") ?? (create.relation as Ast));
      if (name !== undefined) changes.push({ table: name, columns: [] });
    } else if (alter?.objtype === "OBJECT_TABLE") {
      const name = relationName(alter.relation as Ast);
      if (name !== undefined)
        for (const command of list(alter.cmds)) {
          const cmd = node(command, "AlterTableCmd");
          const column =
            cmd?.subtype === "AT_AddColumn"
              ? node(cmd.def, "ColumnDef")?.colname
              : COLUMN_COMMANDS.has(String(cmd?.subtype))
                ? cmd?.name
                : undefined;
          changes.push({ table: name, columns: typeof column === "string" ? [column] : [] });
        }
    } else if (rename?.renameType === "OBJECT_TABLE" && typeof rename.newname === "string") {
      const name = relationName(rename.relation as Ast);
      const schema = (rename.relation as Ast | undefined)?.schemaname;
      if (name !== undefined)
        changes.push(
          { table: name, columns: [] },
          {
            table:
              typeof schema === "string" && schema !== "public"
                ? `${schema}.${rename.newname}`
                : rename.newname,
            columns: [],
          },
        );
    } else if (
      rename?.renameType === "OBJECT_COLUMN" &&
      typeof rename.subname === "string" &&
      typeof rename.newname === "string"
    ) {
      const name = relationName(rename.relation as Ast);
      if (name !== undefined)
        changes.push({ table: name, columns: [rename.subname, rename.newname] });
    } else if (drop?.removeType === "OBJECT_TABLE")
      for (const object of list(drop.objects)) {
        const name = dottedName(names(node(object, "List")?.items));
        if (name !== undefined) changes.push({ table: name, columns: [] });
      }
    statements.push({
      startLine,
      endLine,
      changes,
      ...(changes.length
        ? {}
        : {
            unfollowed: type
              .replace(/Stmt$/u, "")
              .replace(/(?<=[a-z])(?=[A-Z])/gu, " ")
              .toLowerCase(),
          }),
    });
  }
  return statements;
}

/** The objects a name of a migration's means, of those of its directory: see named. */
export const mapSqlNamed = named;

/**
 * What a statement reads or writes: a column, or a whole table (a row inserted or deleted).
 * `values` are the strings the statement spells out for a column: those it writes into it, or
 * compares it with where it reads it. `computed` marks a write of a value it does not spell out
 * (a parameter, an expression); `parameters`, where each such value is a parameter, are their
 * numbers ($2 is 2), whose values are the code's.
 */
export type MapSqlAccess = Readonly<{
  kind: "READS" | "WRITES";
  table: MapSqlTable;
  column?: MapSqlColumn;
  values?: readonly string[];
  computed?: boolean;
  parameters?: readonly number[];
}>;
/** Why the map does not work out what SQL reads or writes: reasons only SQL's relations give. */
export const MAP_SQL_REASONS = [
  "SQL_DYNAMIC",
  "SQL_NOT_PARSED",
  "DATA_NOT_IN_SCHEMA",
  "DATA_AMBIGUOUS",
  "DATABASE_OBJECT_NOT_FOLLOWED",
] as const satisfies readonly NonNullable<MapRelation["unresolvedReason"]>[];
/** Something of a statement the map does not work out, said rather than guessed. */
export type MapSqlIssue = Readonly<{
  kind: "READS" | "WRITES";
  reason: (typeof MAP_SQL_REASONS)[number];
  target: string;
}>;
/** A column of a table a statement gives back, under the name it gives it. */
export type MapSqlResult = Readonly<{ table: MapSqlTable; column: MapSqlColumn }>;
/**
 * `results`: the rows' columns that are a table's, by their names: the items of its outermost
 * SELECT, or of its RETURNING, that are a column (cast or not) or every column of a table.
 */
export type MapSqlStatement = Readonly<{
  accesses: readonly MapSqlAccess[];
  issues: readonly MapSqlIssue[];
  results: ReadonlyMap<string, MapSqlResult>;
}>;

// A part of the text not worked out stands in the parsed statement as a name of its own, or as
// nothing where a name does not parse there.
const UNKNOWN_NAME = "__layermap_unknown";
const unknownName = (name: string | undefined) => name?.startsWith(UNKNOWN_NAME) === true;
// Postgres's own catalogs, which no migration creates.
const SYSTEM = /^(?:pg_catalog\.|information_schema\.|pg_)/u;
const WRITING = /^\s*(?:with\b[\s\S]*?\)\s*)?(?:insert|update|delete|merge)\b/iu;

type Range = Readonly<{
  alias: string;
  /** The table it is; none for a subquery, a function or a CTE, whose columns are not tables'. */
  table?: MapSqlTable;
}>;
type Scope = Readonly<{
  ranges: Range[];
  ctes: ReadonlySet<string>;
  parent?: Scope;
  /** Where ORDER BY and GROUP BY are read: the names the statement's own output gives. */
  outputs?: ReadonlySet<string>;
}>;

/**
 * The strings an expression spells out: a constant ('x', 'x'::text), each branch of a CASE, or
 * each item of a list; null and other constants (numbers, booleans) are none. Undefined where a
 * value is not spelled out: a parameter, a column, a function's result.
 */
export function mapSqlConstants(value: unknown): readonly string[] | undefined {
  if (Array.isArray(value)) {
    const found: string[] = [];
    for (const item of value) {
      const values = mapSqlConstants(item);
      if (!values) return undefined;
      found.push(...values);
    }
    return found;
  }
  const cast = node(value, "TypeCast");
  if (cast) return mapSqlConstants(cast.arg);
  const constant = node(value, "A_Const");
  if (constant) {
    const spelled = node(constant, "sval")?.sval;
    return typeof spelled === "string" ? [spelled] : [];
  }
  const branches = node(value, "CaseExpr");
  if (branches)
    return mapSqlConstants([
      ...list(branches.args).map((item) => node(item, "CaseWhen")?.result),
      ...(branches.defresult ? [branches.defresult] : []),
    ]);
  return undefined;
}

// The number of the parameter a value is ($2, $2::text), if it is one.
function parameterOf(value: unknown): number | undefined {
  const cast = node(value, "TypeCast");
  if (cast) return parameterOf(cast.arg);
  const number = node(value, "ParamRef")?.number;
  return typeof number === "number" ? number : undefined;
}

/** What a statement of a code file reads and writes of the migrations' tables. */
export function mapSqlStatement(
  source: string,
  database: MapDatabase,
  file: string,
): MapSqlStatement {
  const writing = WRITING.test(source.replaceAll(MAP_SQL_UNKNOWN, " "));
  const statementKind = writing ? "WRITES" : "READS";
  const accesses = new Map<string, MapSqlAccess>();
  const issues = new Map<string, MapSqlIssue>();
  const issue = (kind: MapSqlIssue["kind"], reason: MapSqlIssue["reason"], target: string) =>
    issues.set(`${kind}\0${reason}\0${target}`, { kind, reason, target });
  const dynamic = source.includes(MAP_SQL_UNKNOWN);
  if (dynamic) issue(statementKind, "SQL_DYNAMIC", "SQL with parts the map does not work out");
  let unknown = 0;
  const result =
    parsed(source.replaceAll(MAP_SQL_UNKNOWN, () => ` ${UNKNOWN_NAME}_${++unknown} `)) ??
    (dynamic ? parsed(source.replaceAll(MAP_SQL_UNKNOWN, " ")) : undefined);
  if (!result) {
    issue(statementKind, "SQL_NOT_PARSED", "SQL the map does not parse as Postgres");
    return { accesses: [], issues: [...issues.values()], results: new Map() };
  }
  // The statement whose rows the call gets: the one it runs alone.
  const statements = result.stmts ?? [];
  const top = statements.length === 1 ? Object.values(statements[0]?.stmt ?? {})[0] : undefined;
  // A name given two columns, or a column and something else, is neither's.
  const results = new Map<string, MapSqlResult | null>();
  const give = (name: string, given: MapSqlResult | null) => {
    const known = results.get(name);
    results.set(name, known === undefined || known?.column === given?.column ? given : null);
  };
  const access = (kind: MapSqlAccess["kind"], table: MapSqlTable, column?: MapSqlColumn) =>
    accesses.set(`${kind}\0${column?.ref ?? table.ref}`, {
      kind,
      table,
      ...(column ? { column } : {}),
    });
  // The strings spelled out for a column, by its access; and the writes of values not spelled out.
  const spelled = new Map<string, Set<string>>();
  const computed = new Set<string>();
  // The parameters written into a column, and the columns written a value neither spelled out nor
  // a parameter.
  const parameters = new Map<string, Set<number>>();
  const opaque = new Set<string>();
  const spell = (kind: MapSqlAccess["kind"], column: MapSqlColumn, values: readonly string[]) => {
    const key = `${kind}\0${column.ref}`;
    const known = spelled.get(key) ?? new Set();
    for (const value of values) known.add(value);
    spelled.set(key, known);
  };
  // What a statement writes into a column: the strings it spells out, or undefined where it
  // does not spell the value out.
  const write = (column: MapSqlColumn | undefined, value: unknown) => {
    if (!column) return;
    const values = node(value, "SetToDefault")
      ? column.default === undefined
        ? undefined
        : [column.default]
      : mapSqlConstants(value);
    const key = `WRITES\0${column.ref}`;
    if (values) {
      spell("WRITES", column, values);
      return;
    }
    computed.add(key);
    const parameter = parameterOf(value);
    if (parameter === undefined) opaque.add(key);
    else parameters.set(key, (parameters.get(key) ?? new Set()).add(parameter));
  };
  const routine = (kind: MapSqlRoutine["kind"], name: string) => {
    const found = nearest(
      named(
        database.routines.filter((item) => item.kind === kind),
        name,
      ),
      file,
    );
    return found !== undefined;
  };
  // The table a name in a statement means, or undefined with the reason said.
  const resolve = (name: string, kind: MapSqlAccess["kind"]): MapSqlTable | undefined => {
    if (unknownName(name.split(".").at(-1)) || SYSTEM.test(name)) return undefined;
    const found = nearest(named(database.tables, name), file);
    if (found === "AMBIGUOUS") issue(kind, "DATA_AMBIGUOUS", name);
    else if (found) return found;
    else if (routine("VIEW", name)) issue(kind, "DATABASE_OBJECT_NOT_FOLLOWED", `view ${name}`);
    else issue(kind, "DATA_NOT_IN_SCHEMA", name);
    return undefined;
  };
  const columnOf = (table: MapSqlTable, name: string, kind: MapSqlAccess["kind"]) => {
    if (unknownName(name)) return;
    const column = table.columns.get(name);
    if (column) access(kind, table, column);
    else issue(kind, "DATA_NOT_IN_SCHEMA", `${table.name}.${name}`);
    return column;
  };
  const everyColumn = (table: MapSqlTable, kind: MapSqlAccess["kind"]) => {
    for (const column of table.columns.values()) access(kind, table, column);
  };
  const written = (table: MapSqlTable) => {
    access("WRITES", table);
    for (const trigger of table.triggers)
      issue("WRITES", "DATABASE_OBJECT_NOT_FOLLOWED", `trigger ${trigger} on ${table.name}`);
  };
  const find = (scope: Scope | undefined, alias: string): Range | undefined => {
    for (let at = scope; at; at = at.parent) {
      const range = at.ranges.find((item) => item.alias === alias);
      if (range) return range;
    }
    return undefined;
  };
  // A name without a table: the one table of the nearest level having the column, unless a
  // subquery, function or CTE there may be what has it.
  const unqualified = (scope: Scope | undefined, name: string): MapSqlColumn | undefined => {
    if (unknownName(name) || scope?.outputs?.has(name)) return;
    const tables: string[] = [];
    for (let at = scope; at; at = at.parent) {
      const having = at.ranges.filter((range) => range.table?.columns.has(name));
      if (having.length === 1) {
        const table = having[0]?.table as MapSqlTable;
        const column = table.columns.get(name) as MapSqlColumn;
        access("READS", table, column);
        return column;
      }
      if (having.length > 1) {
        const tables = [...new Set(having.map((range) => range.table?.name))].join(" or ");
        issue("READS", "DATA_AMBIGUOUS", `${name} (${tables})`);
        return;
      }
      if (at.ranges.some((range) => !range.table)) return;
      for (const range of at.ranges) if (range.table) tables.push(range.table.name);
    }
    // Every table around it is known, and none has it; in SQL with parts not worked out, those
    // parts may.
    if (tables.length && !dynamic)
      issue(
        "READS",
        "DATA_NOT_IN_SCHEMA",
        tables.length === 1
          ? `${tables[0]}.${name}`
          : `${name} (${[...new Set(tables)].join(", ")})`,
      );
  };
  const columnRef = (ref: Ast, scope: Scope | undefined): MapSqlColumn | undefined => {
    const fields = list(ref.fields);
    const star = fields.some((field) => node(field, "A_Star"));
    const parts = fields.map(text);
    if (star) {
      const qualifier = parts.slice(0, -1);
      if (qualifier.length) {
        const range = find(scope, qualifier.at(-1) as string);
        if (range?.table) everyColumn(range.table, "READS");
      } else
        for (const range of scope?.ranges ?? []) if (range.table) everyColumn(range.table, "READS");
      return;
    }
    if (parts.some((part) => part === undefined)) return;
    if (parts.length === 1) return unqualified(scope, parts[0] as string);
    const name = parts.at(-1) as string;
    const qualifier = parts.slice(0, -1).join(".");
    const range = find(scope, qualifier) ?? find(scope, parts.at(-2) as string);
    if (range) return range.table ? columnOf(range.table, name, "READS") : undefined;
    // In SQL with parts not worked out, a qualifier no range has may be one those parts name.
    if (dynamic) return;
    const table = resolve(qualifier, "READS");
    return table ? columnOf(table, name, "READS") : undefined;
  };
  // A column compared with strings the SQL spells out: = and <> either way round, IN and NOT IN,
  // = ANY and <> ALL of an array, and CASE column WHEN.
  const compared = (expression: Ast, scope: Scope | undefined) => {
    const ref = (value: unknown) => node(value, "ColumnRef");
    const operator = text(list(expression.name)[0]);
    const kind = expression.kind;
    let column: Ast | undefined;
    let values: readonly string[] | undefined;
    if (kind === "AEXPR_OP" && (operator === "=" || operator === "<>" || operator === "!=")) {
      column = ref(expression.lexpr) ?? ref(expression.rexpr);
      values = mapSqlConstants(
        column === ref(expression.lexpr) ? expression.rexpr : expression.lexpr,
      );
    } else if (kind === "AEXPR_IN") {
      column = ref(expression.lexpr);
      values = mapSqlConstants(node(expression.rexpr, "List")?.items);
    } else if (kind === "AEXPR_OP_ANY" || kind === "AEXPR_OP_ALL") {
      column = ref(expression.lexpr);
      values = mapSqlConstants(node(expression.rexpr, "A_ArrayExpr")?.elements);
    }
    if (!column || !values?.length) return;
    const found = columnRef(column, scope);
    if (found) spell("READS", found, values);
  };
  const cased = (expression: Ast, scope: Scope | undefined) => {
    const column = node(expression.arg, "ColumnRef");
    const values = mapSqlConstants(
      list(expression.args).map((item) => node(item, "CaseWhen")?.expr),
    );
    const found = column && values?.length ? columnRef(column, scope) : undefined;
    if (found && values) spell("READS", found, values);
  };
  const funcCall = (call: Ast) => {
    const name = dottedName(names(call.funcname));
    if (name !== undefined && routine("FUNCTION", name))
      issue(statementKind, "DATABASE_OBJECT_NOT_FOLLOWED", `function ${name}`);
  };
  const aliasOf = (value: unknown) => {
    const name = node(value, "Alias")?.aliasname ?? (value as Ast | undefined)?.aliasname;
    return typeof name === "string" ? name : undefined;
  };
  // A FROM item's ranges, and the expressions under it walked once they are known.
  const fromItem = (item: unknown, scope: Scope, later: (() => void)[]) => {
    const range = node(item, "RangeVar");
    if (range) {
      const name = relationName(range);
      if (name === undefined) return;
      const alias = aliasOf(range.alias) ?? name.split(".").at(-1) ?? name;
      if ([...ctesOf(scope)].includes(name)) {
        scope.ranges.push({ alias });
        return;
      }
      const table = resolve(name, "READS");
      if (table) access("READS", table);
      scope.ranges.push(table ? { alias, table } : { alias });
      return;
    }
    const join = node(item, "JoinExpr");
    if (join) {
      fromItem(join.larg, scope, later);
      fromItem(join.rarg, scope, later);
      later.push(() => {
        walk(join.quals, scope);
        for (const name of names(join.usingClause))
          if (name !== undefined) unqualified(scope, name);
      });
      const alias = aliasOf(join.alias);
      if (alias) scope.ranges.push({ alias });
      return;
    }
    const subselect = node(item, "RangeSubselect");
    if (subselect) {
      later.push(() => walk(subselect.subquery, scope));
      scope.ranges.push({ alias: aliasOf(subselect.alias) ?? "" });
      return;
    }
    const functions = node(item, "RangeFunction");
    if (functions) {
      later.push(() => walk(functions.functions, scope));
      scope.ranges.push({ alias: aliasOf(functions.alias) ?? "" });
      return;
    }
    later.push(() => walk(item, scope));
  };
  function* ctesOf(scope: Scope | undefined) {
    for (let at = scope; at; at = at.parent) yield* at.ctes;
  }
  const withScope = (withClause: unknown, parent: Scope | undefined): Scope => {
    const ctes = new Set<string>();
    const scope: Scope = { ranges: [], ctes, ...(parent ? { parent } : {}) };
    for (const cte of list(node(withClause, "WithClause")?.ctes ?? (withClause as Ast)?.ctes)) {
      const expression = node(cte, "CommonTableExpr");
      if (typeof expression?.ctename === "string") ctes.add(expression.ctename);
      walk(expression?.ctequery, scope);
    }
    return scope;
  };
  // The items of the rows a statement gives back, walked as its other expressions are.
  const gives = (items: unknown, scope: Scope) => {
    for (const item of list(items)) {
      const target = node(item, "ResTarget");
      if (!target) continue;
      let value = target.val;
      for (let cast = node(value, "TypeCast"); cast; cast = node(value, "TypeCast"))
        value = cast.arg;
      const ref = node(value, "ColumnRef");
      const named = typeof target.name === "string" ? target.name : undefined;
      const fields = list(ref?.fields);
      if (ref && fields.some((field) => node(field, "A_Star"))) {
        const qualifier = fields.map(text).slice(0, -1).at(-1);
        const ranges = qualifier === undefined ? scope.ranges : [find(scope, qualifier)];
        for (const range of ranges)
          for (const column of range?.table?.columns.values() ?? [])
            give(column.name, { table: range?.table as MapSqlTable, column });
        continue;
      }
      const name = named ?? (ref ? text(fields.at(-1)) : undefined);
      if (name === undefined) continue;
      const column = ref ? columnRef(ref, scope) : undefined;
      const range =
        column &&
        [...ranges(scope)].find((item) => item.table?.columns.get(column.name) === column);
      give(name, column && range?.table ? { table: range.table, column } : null);
    }
  };
  function* ranges(scope: Scope | undefined) {
    for (let at = scope; at; at = at.parent) yield* at.ranges;
  }
  const select = (statement: Ast, parent: Scope | undefined) => {
    if (statement.op && statement.op !== "SETOP_NONE") {
      const outer = statement.withClause ? withScope(statement.withClause, parent) : parent;
      // The two sides are the statement's own kind, unwrapped.
      for (const side of [statement.larg, statement.rarg])
        if (side && typeof side === "object") select(side as Ast, outer);
      return;
    }
    const around = statement.withClause ? withScope(statement.withClause, parent) : parent;
    const scope: Scope = { ranges: [], ctes: new Set(), ...(around ? { parent: around } : {}) };
    const later: (() => void)[] = [];
    for (const item of list(statement.fromClause)) fromItem(item, scope, later);
    for (const run of later) run();
    for (const key of [
      "targetList",
      "whereClause",
      "havingClause",
      "windowClause",
      "distinctClause",
      "valuesLists",
      "limitCount",
      "limitOffset",
    ])
      walk(statement[key], scope);
    const outputs = new Set<string>();
    for (const item of list(statement.targetList)) {
      const name = node(item, "ResTarget")?.name;
      if (typeof name === "string") outputs.add(name);
    }
    for (const key of ["groupClause", "sortClause"]) walk(statement[key], { ...scope, outputs });
    if (statement === top) gives(statement.targetList, scope);
  };
  const target = (statement: Ast, parent: Scope | undefined) => {
    const around = statement.withClause ? withScope(statement.withClause, parent) : parent;
    const relation = statement.relation as Ast | undefined;
    const name = relationName(relation);
    const table = name === undefined ? undefined : resolve(name, "WRITES");
    const alias = aliasOf(relation?.alias) ?? name?.split(".").at(-1) ?? "";
    const scope: Scope = {
      ranges: [table ? { alias, table } : { alias }],
      ctes: new Set(),
      ...(around ? { parent: around } : {}),
    };
    return { table, scope, around };
  };
  const returning = (statement: Ast, scope: Scope) => {
    const items =
      node(statement.returningClause, "ReturningClause")?.exprs ??
      (statement.returningClause as Ast | undefined)?.exprs;
    walk(items, scope);
    if (statement === top) gives(items, scope);
  };
  const assignments = (targets: unknown, table: MapSqlTable | undefined, scope: Scope) => {
    for (const item of list(targets)) {
      const assignment = node(item, "ResTarget");
      if (!assignment) continue;
      if (table && typeof assignment.name === "string")
        write(columnOf(table, assignment.name, "WRITES"), assignment.val);
      walk(assignment.val, scope);
    }
  };
  const insert = (statement: Ast, parent: Scope | undefined) => {
    const { table, scope, around } = target(statement, parent);
    if (table) {
      written(table);
      const columns = list(statement.cols);
      if (!columns.length) everyColumn(table, "WRITES");
      // The rows it inserts, where they are spelled out: VALUES, or a SELECT of no table.
      const source = node(statement.selectStmt, "SelectStmt");
      const rows: readonly (readonly unknown[])[] | undefined = source?.valuesLists
        ? list(source.valuesLists).map((row) => list(node(row, "List")?.items))
        : source && !list(source.fromClause).length && source.op === "SETOP_NONE"
          ? [list(source.targetList).map((item) => node(item, "ResTarget")?.val)]
          : undefined;
      columns.forEach((item, index) => {
        const name = node(item, "ResTarget")?.name;
        if (typeof name !== "string") return;
        const column = columnOf(table, name, "WRITES");
        if (!rows) write(column, undefined);
        for (const row of rows ?? []) write(column, row[index]);
      });
    }
    walk(statement.selectStmt, around);
    const conflict =
      node(statement.onConflictClause, "OnConflictClause") ??
      (statement.onConflictClause as Ast | undefined);
    if (conflict) {
      // excluded holds the row being inserted, not the table's.
      const inConflict: Scope = {
        ranges: [...scope.ranges, { alias: "excluded" }],
        ctes: new Set(),
        ...(around ? { parent: around } : {}),
      };
      assignments(conflict.targetList, table, inConflict);
      walk(conflict.whereClause, inConflict);
    }
    returning(statement, scope);
  };
  const update = (statement: Ast, parent: Scope | undefined) => {
    const { table, scope } = target(statement, parent);
    if (table) written(table);
    const later: (() => void)[] = [];
    for (const item of list(statement.fromClause)) fromItem(item, scope, later);
    for (const run of later) run();
    assignments(statement.targetList, table, scope);
    walk(statement.whereClause, scope);
    returning(statement, scope);
  };
  const remove = (statement: Ast, parent: Scope | undefined) => {
    const { table, scope } = target(statement, parent);
    if (table) written(table);
    const later: (() => void)[] = [];
    for (const item of list(statement.usingClause)) fromItem(item, scope, later);
    for (const run of later) run();
    walk(statement.whereClause, scope);
    returning(statement, scope);
  };
  function walk(value: unknown, scope: Scope | undefined): void {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, scope);
      return;
    }
    if (!value || typeof value !== "object") return;
    const [type, inner] = Object.entries(value as Ast)[0] ?? [];
    if (type === undefined || !inner || typeof inner !== "object") return;
    const body = inner as Ast;
    switch (type) {
      case "SelectStmt":
        select(body, scope);
        return;
      case "InsertStmt":
        insert(body, scope);
        return;
      case "UpdateStmt":
        update(body, scope);
        return;
      case "DeleteStmt":
        remove(body, scope);
        return;
      case "ColumnRef":
        columnRef(body, scope);
        return;
      case "A_Expr":
        compared(body, scope);
        break;
      case "CaseExpr":
        cased(body, scope);
        break;
      case "FuncCall":
        funcCall(body);
        break;
      case "CallStmt":
        funcCall(node(body.funccall, "FuncCall") ?? (body.funccall as Ast));
        return;
      case "RangeVar": {
        // A table named outside a FROM list: LOCK TABLE, a MERGE target and the like.
        const name = relationName(body);
        const table = name === undefined ? undefined : resolve(name, statementKind);
        if (table) access(statementKind, table);
        return;
      }
      case "ResTarget":
        walk(body.val, scope);
        return;
      case "LockingClause":
        return;
    }
    for (const child of Object.values(body))
      if (child && typeof child === "object") walk(child, scope);
  }
  for (const raw of statements) walk(raw.stmt, undefined);
  return {
    accesses: [...accesses].map(([key, item]) => {
      const values = [...(spelled.get(key) ?? [])];
      const given = parameters.get(key);
      return {
        ...item,
        ...(values.length ? { values } : {}),
        ...(computed.has(key) ? { computed: true } : {}),
        ...(given && !opaque.has(key) ? { parameters: [...given] } : {}),
      };
    }),
    issues: [...issues.values()],
    results: new Map(
      [...results].flatMap(([name, given]) => (given ? [[name, given] as const] : [])),
    ),
  };
}

/** Spelled-out values as the map keeps them: as many and as long as its schema holds. */
export const mapSqlValues = (values: readonly string[] | undefined) => {
  const kept = [...new Set(values ?? [])].filter((value) => value.length <= MAP_VALUE_LENGTH);
  return kept.length ? { values: kept.slice(0, MAP_VALUES) } : {};
};

/**
 * What a write puts into a column whose values a check limits, where each value it does not spell
 * out is a parameter whose type in the code lets it be only some of them: those and the ones it
 * spells out. Undefined where the types say no more than the check does, or may be other values.
 */
function typedValues(
  access: MapSqlAccess,
  given: MapNote["parameters"],
): readonly string[] | undefined {
  const allowed = access.column?.values;
  if (access.kind !== "WRITES" || !access.parameters || !allowed || !given) return undefined;
  const found = new Set(access.values);
  for (const parameter of access.parameters) {
    const values = given[parameter - 1];
    if (!values) return undefined;
    for (const value of values) found.add(value);
  }
  const values = [...found];
  return values.length &&
    values.length < allowed.length &&
    values.every((value) => allowed.includes(value))
    ? values
    : undefined;
}

const WORKED = new Set<MapNote["kind"]>(["SQL_STATEMENT", "VALUE_COMPARISON"]);

/**
 * A context's analysis with the SQL its code runs turned into the reads and writes of the
 * migrations' tables and columns, from the declaration running it at the call; what is not worked
 * out is an unresolved relation saying why. The code comparing a property of the rows a query
 * gives, as the type the call declares for them says, reads the column the query gives it. The
 * SQL and the comparisons themselves are not kept.
 */
export function mapSqlRelations(analysis: MapAnalysis, database: MapDatabase): MapAnalysis {
  const statements = analysis.notes.filter((note) => note.kind === "SQL_STATEMENT");
  const comparisons = analysis.notes.filter((note) => note.kind === "VALUE_COMPARISON");
  if (!statements.length && !comparisons.length) return analysis;
  const relations = [...analysis.relations];
  const seen = new Set(relations.map((relation) => relation.id));
  const add = (relation: Omit<MapRelation, "id">) => {
    const id = digestValue(relation);
    if (seen.has(id)) return;
    seen.add(id);
    relations.push({ ...relation, id });
  };
  // The columns the rows' properties hold, by the keys the properties are known by.
  const held = new Map<string, Map<string, MapSqlResult>>();
  for (const note of statements) {
    const found = mapSqlStatement(note.text, database, note.anchor.path);
    for (const { name, keys } of note.row ?? []) {
      const given = found.results.get(name);
      if (!given) continue;
      for (const key of keys) {
        const columns = held.get(key) ?? new Map<string, MapSqlResult>();
        held.set(key, columns.set(given.column.ref, given));
      }
    }
    const route = note.route ? { argument: note.route } : {};
    for (const access of found.accesses) {
      const { kind, table, column } = access;
      const typed = typedValues(access, note.parameters);
      add({
        from: note.entityRef,
        to: column?.ref ?? table.ref,
        kind,
        anchor: note.anchor,
        target: column ? `${table.name}.${column.name}` : table.name,
        basis: "SYNTAX_DECLARED",
        ...route,
        ...(typed
          ? { ...mapSqlValues(typed), typed: true as const }
          : {
              ...mapSqlValues(access.values),
              ...(access.computed ? { computed: true as const } : {}),
            }),
      });
    }
    for (const { kind, reason, target } of found.issues)
      add({
        from: note.entityRef,
        kind,
        anchor: note.anchor,
        target,
        basis: "UNRESOLVED",
        unresolvedReason: reason,
        ...route,
      });
  }
  for (const note of comparisons) {
    const columns = new Map<string, MapSqlResult>();
    for (const key of note.keys ?? [])
      for (const [ref, given] of held.get(key) ?? []) columns.set(ref, given);
    for (const { table, column } of columns.values())
      add({
        from: note.entityRef,
        to: column.ref,
        kind: "READS",
        anchor: note.anchor,
        target: `${table.name}.${column.name}`,
        basis: "TYPE_RESOLVED",
        ...mapSqlValues(note.values),
        row: true,
      });
  }
  return {
    ...analysis,
    relations,
    notes: analysis.notes.filter((note) => !WORKED.has(note.kind)),
  };
}
