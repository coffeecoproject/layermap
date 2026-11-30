import { digestValue } from "./digest";
import type { MapLanguage, MapLanguageAnalyzer, MapLanguageSession } from "./project-map-language";
import { MapOutputCollector } from "./project-map-output";
import { MapSourcePositions } from "./project-map-source-positions";
import { type MapDatabase, mapDatabase, mapSqlParser, mapSqlValues } from "./project-map-sql";
import { MAP_VALUE_LENGTH, type MapAnalysis, type MapObject } from "./project-map-types";

/** SQL files: the migrations whose tables and columns the code's SQL reads and writes. */
export const mapSqlPath = (path: string) => /\.sql$/iu.test(path);

const EMPTY: MapDatabase = Object.freeze({ tables: [], routines: [], gaps: [], files: [] });

/** The database the migrations among these files leave. */
export async function mapDatabaseOf(files: Readonly<Record<string, string>>) {
  const sql = Object.keys(files).filter(mapSqlPath);
  if (!sql.length) return EMPTY;
  await mapSqlParser();
  return mapDatabase(Object.fromEntries(sql.map((path) => [path, files[path] as string])));
}

export const SQL_MAP_LANGUAGE: MapLanguage = Object.freeze({
  id: "postgres-18-sql-map-v2",
  claims: mapSqlPath,
  reads: () => false,
  create: () => new SqlMapAnalyzer(),
});

/**
 * Postgres migrations, as one context: each file, and the tables and columns the files leave
 * once all have run, each at the statement that gave it its present name.
 */
export class SqlMapAnalyzer implements MapLanguageAnalyzer {
  readonly id = SQL_MAP_LANGUAGE.id;
  readonly claims = SQL_MAP_LANGUAGE.claims;
  readonly reads = SQL_MAP_LANGUAGE.reads;

  async analyze(session: MapLanguageSession): Promise<void> {
    const files = session.readable.map((entry) => entry.path).filter(mapSqlPath);
    const contextRef = digestValue({ analyzer: this.id, purpose: "DATABASE" });
    const reused = session.reuse(contextRef, {}, files);
    if (reused) {
      session.accept(reused);
      return;
    }
    const texts: Record<string, string> = Object.create(null);
    for (const path of files) texts[path] = session.texts[path] as string;
    const database = await mapDatabaseOf(texts);
    const analysis: MapAnalysis = {
      contexts: [
        {
          ref: contextRef,
          optionsDigest: digestValue({ analyzer: this.id }),
          mode: "INFERRED",
          inputFiles: files,
          configurationFiles: [],
        },
      ],
      objects: [],
      relations: [],
      notes: [],
      gaps: [...database.gaps],
      parsedFiles: [...database.files].sort(),
      requiredFiles: [],
    };
    const collect = new MapOutputCollector(analysis);
    const positions = new MapSourcePositions(texts);
    const object = (value: Omit<MapObject, "contextRef" | "contextRole">) => {
      const made: MapObject = { ...value, contextRef, contextRole: "DEFAULT" };
      collect.object(made);
      return made;
    };
    const fileObjects = new Map<string, MapObject>();
    for (const path of database.files) {
      const text = texts[path] as string;
      fileObjects.set(
        path,
        object({
          id: digestValue({ contextRef, path }),
          kind: "FILE",
          name: path,
          anchor: positions.span(path, 0, text.length),
          exported: false,
          language: "sql",
          parsing: "PARSED",
        }),
      );
    }
    for (const table of database.tables) {
      const file = fileObjects.get(table.span.path) as MapObject;
      const made = object({
        id: table.ref,
        kind: "TABLE",
        name: table.name,
        anchor: positions.span(table.span.path, table.span.start, table.span.end),
        exported: true,
      });
      collect.relation({
        from: file.id,
        to: made.id,
        kind: "CONTAINS",
        anchor: made.anchor,
        target: made.name,
        basis: "SYNTAX_DECLARED",
      });
      for (const column of table.columns.values()) {
        const anchor = positions.span(column.span.path, column.span.start, column.span.end);
        collect.relation({
          from: made.id,
          to: object({
            id: column.ref,
            kind: "COLUMN",
            name: column.name,
            anchor,
            exported: true,
            ...mapSqlValues(column.values),
            ...(column.default !== undefined && column.default.length <= MAP_VALUE_LENGTH
              ? { default: column.default }
              : {}),
          }).id,
          kind: "CONTAINS",
          anchor,
          target: column.name,
          basis: "SYNTAX_DECLARED",
        });
      }
    }
    session.accept(analysis);
  }
}
