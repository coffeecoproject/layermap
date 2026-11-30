import type { MapModuleDependency, MapReuseImport } from "./project-map-dependencies";
import type { MapStrandedNames } from "./project-map-names";
import type { MapSimilarCode } from "./project-map-reuse";

// The diff a change check reads and what the check finds in it: the shapes the reading, the
// trace, the test search and the report share.

/** Inclusive 1-based line ranges. */
export type Lines = readonly (readonly [number, number])[];
/** A diff hunk: where it starts and how many lines it spans in the base and in the working tree. */
export type Hunk = Readonly<{ baseStart: number; baseCount: number; start: number; count: number }>;

export type MapChangedFile = Readonly<{
  /** Path in the working tree; for a deleted file, its path in the base. */
  path: string;
  /** Path in the base, when the file existed there. */
  basePath?: string;
  status: "ADDED" | "MODIFIED" | "DELETED" | "RENAMED";
  /**
   * Lines added or changed in the working tree. A pure deletion is the point between two lines,
   * written as the range from the line after it back to the line before it: only code around both
   * contains it.
   */
  lines: Lines;
  /** Lines removed or changed in the base. */
  baseLines: Lines;
  /** The diff's hunks in order, which place each line it left unchanged in the working tree. */
  hunks: readonly Hunk[];
  /** The text of the lines removed or changed in the base, in order. */
  removed: readonly string[];
  binary: boolean;
  /** A changed test file's text in the base, to tell which of its existing tests changed. */
  baseText?: string;
  /**
   * Of the changed lines of a TypeScript file, those whose code changed once its types are erased:
   * a change to types alone, comments or layout runs nothing new. Written as lines is; absent where
   * that is not worked out (another language, a test, a file with decorators), as every changed
   * line then counts.
   */
  runtime?: Lines;
}>;

export type MapChanges = Readonly<{
  base: string;
  commit: string;
  files: readonly MapChangedFile[];
  /** Changed files whose paths git quotes (a tab, a newline or a quote), which are not checked. */
  quoted: readonly string[];
  /** Environment variables and configuration keys the diff removed that other files still use. */
  stranded: MapStrandedNames;
  /**
   * What git said of the working tree against the commit, as a digest: with the commit, it tells
   * the content of every file git sees, which the working version leaves out for files it does not
   * read (binary ones are known by size alone).
   */
  digest: string;
}>;

export type MapChangeEntry = Readonly<{
  /** The route, or the declaration at the top of a call chain. */
  label: string;
  route: boolean;
  /** "via" chain from the entry down toward the changed declaration, a few hops at most. */
  chain: readonly string[];
  site?: string;
  certain: boolean;
  /** A route the diff removes: what the base's code reached through it, at the base's site. */
  removed?: boolean;
}>;

/**
 * Something the map cannot see, to check by hand. A note of a kind a change can have many of (a
 * file's top-level code, a file the map does not analyze, a declaration nothing calls, a changed
 * route registration) names its kind and subject, and the report lists the notes of a kind on one
 * line.
 */
export type MapUnclear = Readonly<{
  /** The note in full, as check --json lists it. */
  text: string;
  group?: Readonly<{
    kind: "TOP_LEVEL" | "UNMAPPED" | "NO_CALLERS" | "NO_USE" | "REGISTRATION" | "DATA";
    /**
     * What the note is about, as the kind's line names it: the file, with its kind when the map does
     * not analyze it; the declaration; for a registration, where it is.
     */
    subject: string;
    /** For a changed registration, the route it registers. */
    route?: string;
  }>;
}>;

export type MapChangeImpact = Readonly<{
  changed: readonly string[];
  /** Removed or renamed declarations, with the code the diff left unchanged that still uses them. */
  removed: readonly Readonly<{ declaration: string; usedBy: readonly string[] }>[];
  /** Existing tests whose code the diff changed or removed: expectations that held before it. */
  rewrittenTests: readonly Readonly<{ path: string; names: readonly string[] }>[];
  entries: readonly MapChangeEntry[];
  /** Related test files, closest first: rank 0 calls the change ... 4 imports it indirectly. */
  tests: readonly Readonly<{ path: string; names: readonly string[]; why: string; rank: number }>[];
  /**
   * The areas (a Go or Java package, another language's file) whose code the tests call the change
   * through, with those tests: more than one means the changed code serves several features.
   */
  areas: readonly Readonly<{
    area: string;
    through: readonly string[];
    tests: readonly Readonly<{ path: string; names: readonly string[] }>[];
  }>[];
  unclear: readonly MapUnclear[];
  /**
   * Where the check itself stopped short (a search cut by the deadline, a limit or git, the trace
   * stopping at its limits), so what it would have found is missing; shown before anything else.
   */
  incomplete: readonly string[];
  /**
   * Changed files the map does not follow, by kind (configuration, dependencies, migrations even
   * where their code is mapped, templates, scripts, styles, binaries; not documentation): which
   * tests their change reaches is not known, as unclear also says.
   */
  unmapped: readonly Readonly<{ path: string; kind: string }>[];
  /** Routes the base registered in the changed files that they no longer register. */
  removedRoutes: readonly string[];
  /** Declarations the base called from lines the diff removed or changed, which nothing calls now. */
  uncalled: readonly string[];
  /** Imports between the overview's modules that the base did not have. */
  dependencies: readonly MapModuleDependency[];
  /** With test files given, the changed code they do not run as far as the map follows. */
  untested?: MapUntestedChanges;
  /** The related tests running each changed declaration. */
  runBy: MapChangedRunBy;
  /** The code reading what the change writes to the database, and what that code reaches. */
  data: MapDataImpact;
  truncated: boolean;
}>;

/**
 * The database columns and tables the change writes (SQL on its changed lines) or changes (the
 * statements of a changed migration), the code outside the change reading them (for a migration,
 * reading or writing them), and the entry points and tests above that code. Facts, not effects:
 * code reading a column the change writes may or may not depend on what changed in the value.
 *
 * None of it is in `entries`, `tests`, `runBy` or `untested`, which follow the code the change
 * runs: this code does not run the change, it reads what the change leaves in the database. Entry
 * points and tests the calls already reach are not listed again here.
 */
export type MapDataImpact = Readonly<{
  /**
   * Each column (table.column) or table written or changed, named with the directory whose
   * migrations create it; `at`: the changed lines writing or changing it; `users`: the code
   * reading it, with SQL or by comparing its value in the rows a query gives, as the type the
   * code declares for them says (a migration's: using it); `gone`: the migrations no longer have it, and `users` is
   * the code still naming it; `runBy`: the test files running the users, as `runBy` of the change
   * names them (by a call, through other code and other tests' code included, or by requesting a
   * route above them), or reading the column themselves, closest first. Unlike `tests`,
   * it keeps the related tests of the change, so a program choosing tests can tell whether the
   * ones it chose run any code reading the column.
   * `values`: the strings the SQL on the changed lines writes into the column, where it spells
   * them out or the type of a parameter it is given lets it be only some of those the column may
   * hold; `comparing`: those of `users` comparing the column with one of them, in SQL or in
   * code (a state the change sets, and the code checking for it).
   */
  columns: readonly Readonly<{
    column: string;
    at: readonly string[];
    users: readonly string[];
    runBy: readonly string[];
    gone?: boolean;
    values?: readonly string[];
    comparing?: readonly string[];
  }>[];
  /** The entry points above the users, with the columns each reaches them through. */
  entries: readonly (MapChangeEntry & Readonly<{ columns: readonly string[] }>)[];
  /**
   * The test files running the users, by a call or a request found (not by their text alone),
   * or reading a column themselves, closest first: they run after the related tests.
   */
  tests: readonly Readonly<{ path: string; names: readonly string[]; why: string }>[];
  /** Whether following the users' callers stopped at the trace's limits. */
  truncated: boolean;
}>;

/**
 * Which related tests run each changed declaration, so a program choosing some of them can tell
 * what its choice leaves unrun without checking again with those files as `tests`.
 *
 * For test files S chosen from the related tests, judged as `untested` judges them for S:
 * - a declaration with a file of S in `calls` is run by S;
 * - one with files of S in `routes` alone is one `untested.throughRoutes` names;
 * - one with no file of S in either is one `untested.changed` names.
 * `typeOnly` is `untested.typeOnly`: those declarations are not listed, as nothing new runs.
 * What `untested` adds beyond that (the tests outside S that run what S does not, the entry points
 * above it, the requests whose paths are not worked out) takes a check with S given.
 */
export type MapChangedRunBy = Readonly<{
  /**
   * Each changed declaration whose code changed (not those changing types alone; past the trace's
   * limit of changed declarations, which `incomplete` then names, the rest are not followed or
   * listed), labeled as `untested` labels them.
   * `calls`: the related test files whose code calls it, directly or through other code, other
   * tests' code included. `routes`: those not in `calls` requesting, or where the map does not read
   * their requests naming a stretch of the path of, a route whose handler is it or calls it. Both
   * closest first, as `tests` lists them; both empty when no related test is found to run it.
   */
  changed: readonly Readonly<{
    declaration: string;
    calls: readonly string[];
    routes: readonly string[];
  }>[];
  typeOnly: number;
  /** Whether following callers stopped at the trace's limits, so a test above them is not named. */
  truncated: boolean;
}>;

export type MapUntestedChanges = Readonly<{
  /** The changed declarations no code in the given files calls, directly or through other code. */
  changed: readonly string[];
  /**
   * How many changed declarations change types alone: types, interfaces and their members without
   * code, and, in TypeScript, code whose change erases with its types (or is to comments or
   * layout). Nothing new runs, so no test runs it differently: the type checker judges them, not
   * this check.
   */
  typeOnly: number;
  /**
   * Of those, the ones the project's other related tests run, by a call or a route they request,
   * with those test files, closest first.
   */
  runByOthers: readonly Readonly<{ declaration: string; tests: readonly string[] }>[];
  /**
   * Of those, the ones the given tests may run, by sending a request whose path the map does not
   * work out to a route above them, with those given test files.
   */
  mayRun: readonly Readonly<{ declaration: string; tests: readonly string[] }>[];
  /** The entry points above those declarations. */
  entries: readonly MapChangeEntry[];
  /**
   * Changed declarations reached only through a route a given test requests or, where the map
   * does not read its requests, names a stretch of the path of.
   */
  throughRoutes: readonly string[];
  /** The routes above the change the given tests request. */
  routes: readonly string[];
  /** The given files the map has no code for. */
  missing: readonly string[];
  /** Whether following callers above the unreached declarations stopped at the trace's limits. */
  truncated: boolean;
}>;

export type MapReusableCode = MapSimilarCode & Readonly<{ imports: MapReuseImport }>;

export type MapCompileBreaks = Readonly<{
  errors: readonly string[];
  /** Packages the changed code needs that are not there: what comes from them has no type. */
  missing: readonly string[];
  /** Configurations the report says nothing of: they were not compiled on both sides. */
  unchecked: readonly string[];
}>;

// How far the trace follows a change; the report says so where it stopped.
export const LIMITS = Object.freeze({
  depth: 8,
  declarations: 800,
  changed: 200,
  chain: 3,
  byName: 40,
});

export const LIST = Object.freeze({
  changed: 20,
  entries: 40,
  tests: 12,
  unclear: 20,
  /** Subjects named on the line of one kind of note to check by hand. */
  grouped: 8,
  stranded: 12,
  clients: 8,
  names: 6,
  areas: 8,
  areaTests: 3,
  areaNames: 3,
  through: 2,
  dependencies: 12,
  sites: 2,
  similar: 10,
  similarNames: 3,
});
