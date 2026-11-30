import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CodeIndex } from "./code-index";
import type { CodeIndexStore } from "./code-index-store";
import type { CodeIndexSource } from "./code-index-types";
import { digestValue } from "./digest";
import { MapDataChange } from "./project-map-change-data";
import {
  changedInBase,
  changedInWorkingTree,
  git,
  gitOptions,
  overlaps,
  readMapChanges,
  unmappedKind,
} from "./project-map-change-diff";
import {
  type MapChangeEdges,
  type MapChangeLinks,
  mapChangeEdges,
  mapChangeLinks,
} from "./project-map-change-edges";
import { mapRemovedImpact } from "./project-map-change-removed";
import {
  type Importer,
  importerTests,
  type MapPathIndex,
  mapPathIndex,
  mirroredTests,
  RouteRequests,
  routeTests,
  sameDirectoryTests,
  supportTests,
  unworkedRequests,
} from "./project-map-change-tests";
import { mapChangesText } from "./project-map-change-text";
import { type ChangeStart, changedUnits, Tracer } from "./project-map-change-trace";
import {
  LIMITS,
  LIST,
  type MapChangedFile,
  type MapChangedRunBy,
  type MapChangeEntry,
  type MapChangeImpact,
  type MapChanges,
  type MapCompileBreaks,
  type MapDataImpact,
  type MapReusableCode,
  type MapUnclear,
  type MapUntestedChanges,
} from "./project-map-change-types";
import {
  type MapRouteClientSearch,
  mapRegisteredRoute,
  mapRouteLabel,
  routeClients,
  routeRegistrations,
} from "./project-map-clients";
import { mapReuseImports, newModuleDependencies } from "./project-map-dependencies";
import { mapPackageOf } from "./project-map-installed";
import { mapLanguageOf } from "./project-map-language";
import { mapSqlPath } from "./project-map-language-sql";
import { mapMiniprogramTemplate } from "./project-map-miniprogram";
import { MAP_REFERENCES_MAX, type MapDiagnostic } from "./project-map-reference-types";
import { type MapSimilarCode, similarCode } from "./project-map-reuse";
import {
  type MapShapeReader,
  MapShapeUses,
  mapShapeDeadline,
  mapTypeOnly,
} from "./project-map-shapes";
import { MAP_MIGRATION_PATH, mapTestPath } from "./project-map-types";
import { MapViewCache } from "./project-map-view";
import { MapViewGraph, mapDeclarationLabel } from "./project-map-view-graph";

// "What does this change affect?": the declarations a diff touches, the entry points and tests
// their callers reach, and what a static map cannot see. It borrows test impact analysis practice:
// tests are chosen by file (call paths only explain them), an import graph backs up the call
// graph, and anything uncertain is named rather than ruled out. Who uses a changed field or type is
// not in the call graph, so it is found on demand (project-map-shapes.ts).

export async function mapChangeImpact(
  store: CodeIndexStore,
  /** What the check reads of whole versions, read once for all its parts. */
  views: MapViewCache,
  working: string,
  base: string | undefined,
  changes: MapChanges,
  /** What the changed files import and call of other files in both versions. */
  links: MapChangeLinks,
  shapes: Readonly<{ working: MapShapeReader; base: MapShapeReader }>,
  /** When the check stops reading uses and compiling. */
  until: number,
  project?: string,
  tests?: readonly string[],
): Promise<MapChangeImpact> {
  const graph = new MapViewGraph(store, working);
  const memberCalls = views.memberCalls(store, working);
  const tracer = new Tracer(
    graph,
    memberCalls,
    new MapShapeUses(graph, shapes.working, until),
    true,
  );
  const changed: string[] = [];
  const unclear: MapUnclear[] = [];
  const incomplete: string[] = [];
  if (changes.quoted.length)
    incomplete.push(
      `${changes.quoted.length} changed file${changes.quoted.length === 1 ? " has" : "s have"} a tab, a newline or a quote in ${changes.quoted.length === 1 ? "its" : "their"} path, which the map cannot hold, and ${changes.quoted.length === 1 ? "was" : "were"} not checked: ${changes.quoted.slice(0, LIST.names).join(", ")}${changes.quoted.length > LIST.names ? ", …" : ""}`,
    );
  if (changes.stranded.unsearched)
    incomplete.push(
      `the diff removed more environment variables and configuration keys than the check looks up; ${changes.stranded.unsearched} of them were not looked for, so the files still using those are not listed`,
    );
  if (changes.stranded.failed)
    incomplete.push(
      `the text search for the environment variables and configuration keys the diff removed did not finish (${changes.stranded.failed}), so the files still using them are not listed`,
    );
  const unmapped: { path: string; kind: string }[] = [];
  // The changed declarations whose code changed, followed from where it changed, and the label of
  // each. Types, interfaces and their members without code run nothing, and a TypeScript change to
  // types alone (or comments and layout) leaves the code as it was: they are listed, but nothing new
  // runs for the trace to follow, and the type checker judges them.
  const starts: ChangeStart[] = [];
  const traced: string[] = [];
  let typeOnly = 0;
  let untraced = 0;
  // Read once for all changed files, as a large change (thousands of files nobody has added to
  // Git yet) would otherwise query the same importers, and every mapped path, once per file.
  const importers = new Map<string, Importer[]>();
  let mapped: string[] | undefined;
  const mappedPaths = () =>
    (mapped ??= store.database
      .prepare("SELECT DISTINCT path FROM project_map_objects WHERE version_ref = ?")
      .all(working)
      .map((row) => String(row.path)));
  let paths: MapPathIndex | undefined;
  const pathIndex = () => (paths ??= mapPathIndex(mappedPaths()));

  // What the change writes to the database, and the code reading it.
  const data = new MapDataChange(graph, store, working);
  const migrations: MapChangedFile[] = [];
  const topLevelChanged = (path: string) => {
    const text = `top-level code of ${path} changed (imports, constants or registrations)`;
    if (!unclear.some((note) => note.text === text))
      unclear.push({ text, group: { kind: "TOP_LEVEL", subject: path } });
  };
  for (const file of changes.files) {
    const objects = file.status === "DELETED" || file.binary ? [] : graph.objectsAt(file.path);
    if (mapTestPath(file.path)) {
      if (file.status !== "DELETED" && !file.binary)
        tracer.test(file.path, undefined, "changed in this diff", 1);
      continue;
    }
    // Files in a language the map does not analyze have no declarations; whether the capture kept
    // them as files (a host may keep every file) does not make their changes code.
    const template = mapMiniprogramTemplate(file.path);
    const analyzed =
      file.status === "DELETED"
        ? !file.binary && (mapLanguageOf(file.path) !== undefined || template)
        : objects.length > 0 &&
          (mapLanguageOf(file.path) !== undefined ||
            (template && objects.some((object) => object.parsing === "PARSED")));
    // A migration changes the data the code reads, which the map does not follow even where it
    // maps the migration's own code.
    const kind =
      !analyzed || MAP_MIGRATION_PATH.test(file.path)
        ? unmappedKind(file.path, file.binary)
        : undefined;
    if (kind) {
      const deleted = file.status === "DELETED";
      unclear.push({
        text: `${file.path} ${deleted ? "deleted" : "changed"} (${kind}): its effects are not mapped`,
        group: { kind: "UNMAPPED", subject: `${file.path}${deleted ? " deleted" : ""} (${kind})` },
      });
      unmapped.push({ path: file.path, kind });
    }
    if (mapSqlPath(file.path)) migrations.push(file);
    if (!objects.length) continue;
    // The innermost declarations around each changed line; top-level lines belong to the file.
    const { refs: hits } = changedUnits(graph, file.path, file.lines);
    // Of those, the ones whose code changed once types are erased, where that is worked out.
    const lines = file.runtime ?? file.lines;
    const { refs: running, topLevel } = changedUnits(graph, file.path, lines);
    for (const ref of hits) {
      const types = !running.has(ref) || mapTypeOnly(graph, ref);
      if (!types && starts.length >= LIMITS.changed) {
        untraced++;
        continue;
      }
      const label = `${file.path}${template ? " (template)" : `: ${graph.qualifiedName(ref)} ${mapDeclarationLabel(graph.object(ref))}`}${file.status === "ADDED" ? " (new file)" : ""}`;
      changed.push(label);
      if (types) typeOnly++;
      else {
        traced.push(label);
        starts.push(tracer.startsAt(ref, lines));
      }
    }
    // Registrations on changed lines, wherever they are: a call's route literal, a decorator's route.
    for (const relation of graph.relationsFrom(objects.map((object) => object.id))) {
      const route = mapRegisteredRoute(relation);
      if (route && overlaps(lines, relation.anchor.startLine, relation.anchor.endLine)) {
        const site = `${relation.anchor.path}:${relation.anchor.startLine}`;
        unclear.push({
          text: `the registration of ${JSON.stringify(route)} at ${site} changed; check that the route still reaches the right handler`,
          group: { kind: "REGISTRATION", subject: site, route },
        });
      }
    }
    if (!mapSqlPath(file.path)) data.code(objects, lines);
    // A file whose effects are not mapped (a migration's tables and columns are) is said so already.
    if (analyzed && topLevel && file.status !== "ADDED" && !kind) topLevelChanged(file.path);
    // A file's importers back up its callers: tests that import it, even without a mapped call.
    importerTests(graph, objects, tracer, importers);
    sameDirectoryTests(pathIndex(), file.path, tracer);
    mirroredTests(pathIndex(), file.path, tracer);
  }
  await tracer.trace(
    starts.flatMap((start) => start.refs),
    starts.flatMap((start) => start.own),
  );
  let requests: RouteRequests | undefined;
  const routeRequests = () => {
    requests ??= new RouteRequests(store, working, graph, project, until);
    return requests;
  };
  // The tests the code registering a held route reaches, as the trace climbing on would find them:
  // by that code, which the routes one function registers share.
  const reached = new Map<string, Promise<ReadonlySet<string>>>();
  const reaching = (from: Tracer, route: string) => {
    const callers = [...new Set((from.held.get(route) ?? []).map(({ caller }) => caller.ref))];
    const key = callers.sort().join("\u0000");
    let tests = reached.get(key);
    if (!tests) {
      tests = (async () => {
        const above = new Tracer(graph, memberCalls, tracer.shapes);
        await above.trace(callers);
        supportTests(store, working, above);
        return new Set(above.tests.keys());
      })();
      reached.set(key, tests);
    }
    return tests;
  };
  // The tests requesting the routes a trace reaches run what it follows. For a route none is found
  // to request, the trace climbs on to the code registering it, as for a call, unless the tests of
  // that app request its routes in ways the map reads; until no route is left. The routes none is
  // found to request are returned.
  const followRoutes = async (from: Tracer) => {
    const asked = new Set<string>();
    const unfound: string[] = [];
    for (;;) {
      const fresh = [...from.entries.values()].filter(
        (entry) => entry.route && !asked.has(entry.label),
      );
      if (!fresh.length) break;
      for (const entry of fresh) asked.add(entry.label);
      const requested = await routeTests(routeRequests(), fresh, from);
      const unrequested = fresh
        .map((entry) => entry.label)
        .filter((label) => from.held.has(label) && !requested.has(label));
      // Where the tests of the app registering a route request its routes in ways the map reads,
      // none requesting this one says no test runs it, but for those whose request is not worked
      // out; elsewhere the map cannot tell, and the trace climbs on to every test of the app.
      const climbing: string[] = [];
      for (const label of unrequested) {
        const tests = await reaching(from, label);
        const reads = routeRequests().reading;
        if ([...tests].some((file) => reads.has(file))) unfound.push(label);
        else climbing.push(label);
      }
      if (!climbing.length) break;
      await from.release(climbing);
    }
    if (from.held.size)
      await unworkedRequests(routeRequests(), from, (route) => reaching(from, route));
    return unfound;
  };
  const unfound = await followRoutes(tracer);
  if (unfound.length)
    unclear.push({
      text: `no test is found to request ${unfound.length > 1 ? `${unfound.length} routes the change reaches (` : ""}${unfound
        .slice(0, LIST.names)
        .map((label) => JSON.stringify(label))
        .join(
          ", ",
        )}${unfound.length > LIST.names ? ", …" : ""}${unfound.length > 1 ? ")" : ""}: a test requesting ${unfound.length > 1 ? "them" : "it"} in a way the map does not read is not selected`,
    });
  if (requests?.unsearched)
    incomplete.push(
      `the check ran out of time before searching ${requests.unsearched} of the project's runnable tests for the paths of the routes the change reaches, so a test naming one of them there is not selected`,
    );
  const unread = [...tracer.shapes.unread];
  if (unread.length)
    unclear.push({
      text: `who uses ${unread.length} fields or types the change reaches was not read, so what they affect is not known (${unread
        .slice(0, LIST.names)
        .map((ref) => graph.qualifiedName(ref))
        .join(
          ", ",
        )}${unread.length > LIST.names ? ", …" : ""}); project_find_references lists their uses`,
    });
  const untested =
    tests && (await untestedChanges(graph, tracer, memberCalls, starts, traced, tests, typeOnly));
  const runBy = changedRunBy(tracer, starts, traced, typeOnly);
  supportTests(store, working, tracer);
  // The code reading what the change writes to the database, followed up to its entry points and
  // tests as the change is, apart from it: it does not run the change.
  for (const file of migrations) await data.migration(project, file);
  const users = data.users(tracer);
  const readers = new Tracer(graph, memberCalls, tracer.shapes, true);
  if (users.code.size) {
    await readers.trace([...users.code.keys()]);
    await followRoutes(readers);
    supportTests(store, working, readers);
  }
  const written: MapDataImpact = data.report(
    tracer,
    readers,
    users,
    users.code.size ? runningEach(readers, [...users.code.keys()]) : new Map(),
  );
  unclear.push(...data.unclear);

  // What the diff took away, read in the base.
  const taken = base
    ? await mapRemovedImpact({
        store,
        cache: views,
        base,
        graph,
        tracer,
        changes,
        shapes: shapes.base,
        until,
        project,
        mappedPaths,
      })
    : undefined;
  for (const path of taken?.topLevel ?? []) topLevelChanged(path);
  unclear.push(...(taken?.unclear ?? []));

  return {
    changed,
    removed: taken?.removed ?? [],
    rewrittenTests: taken?.rewrittenTests ?? [],
    entries: [...tracer.entries.values()].sort(entryOrder),
    tests: [...tracer.tests]
      .map(([path, test]) => ({
        path,
        names: [...test.names].sort(),
        why: test.why,
        rank: test.rank,
      }))
      .sort(
        (left, right) =>
          left.rank - right.rank || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
      ),
    areas: [...tracer.areas]
      .map(([area, known]) => ({
        area,
        through: [...known.through].sort(),
        tests: [...known.tests]
          .map(([path, names]) => ({ path, names: [...names].sort() }))
          .sort((left, right) => right.names.length - left.names.length),
      }))
      .sort((left, right) => right.tests.length - left.tests.length),
    unclear: [
      ...new Map([...unclear, ...tracer.unclear].map((note) => [note.text, note])).values(),
    ],
    incomplete: [
      ...incomplete,
      ...(untraced
        ? [
            `the diff changes more than ${LIMITS.changed} declarations that run; the ${untraced} after the first ${LIMITS.changed} were not followed, so what only they reach is not listed`,
          ]
        : []),
      ...(tracer.truncated
        ? [
            `the trace stopped at ${LIMITS.depth} levels or ${LIMITS.declarations} declarations; continue with project_explore_map from the last ones`,
          ]
        : []),
      ...(written.truncated
        ? [
            `following the code reading what the change writes to the database stopped at ${LIMITS.depth} levels or ${LIMITS.declarations} declarations, so entry points above it may be missing`,
          ]
        : []),
    ],
    unmapped,
    removedRoutes: taken?.removedRoutes ?? [],
    uncalled: taken?.uncalled ?? [],
    dependencies: newModuleDependencies(store, views, working, changes.files, links.files),
    ...(untested ? { untested } : {}),
    runBy,
    data: { ...written, entries: [...written.entries].sort(entryOrder) },
    truncated: tracer.truncated || untraced > 0,
  };
}

// Certain entries first, routes before other entry points, then by label.
const entryOrder = (left: MapChangeEntry, right: MapChangeEntry) =>
  Number(right.certain) - Number(left.certain) ||
  Number(right.route) - Number(left.route) ||
  (left.label < right.label ? -1 : left.label > right.label ? 1 : 0);

// The changed declarations the given test files do not run as far as the map follows: none of
// their code calls them, and they request no route above them. The entry points above those are
// traced apart, so they are found exactly as the affected entry points are. Whether a test runs a
// declaration is judged as the related tests are found: by its calls, and by the routes it is
// found to request, not by the code registering a route the trace held, which runs the route only
// for the tests requesting it. Where the map does not read a test's requests, its text naming a
// stretch of a route's path is what says it requests the route, as it relates the test.
async function untestedChanges(
  graph: MapViewGraph,
  tracer: Tracer,
  memberCalls: ReturnType<MapViewCache["memberCalls"]>,
  starts: readonly ChangeStart[],
  changed: readonly string[],
  tests: readonly string[],
  typeOnly: number,
): Promise<MapUntestedChanges> {
  const given = new Set(tests);
  const handlers = (requests: ReadonlyMap<string, ReadonlySet<string>>, files: Set<string>) =>
    routeHandlers(tracer, requests, files);
  const requested = requestedRoutes(tracer);
  const routes = [...requested]
    .filter(([, files]) => [...files].some((file) => given.has(file)))
    .map(([label]) => label);
  const { how, truncated } = tracer.reach(
    starts.flatMap((start) => start.refs),
    given,
    handlers(requested, given),
    true,
  );
  const unreached: number[] = [];
  const throughRoutes: string[] = [];
  for (const [at, start] of starts.entries()) {
    const found = start.refs.map((ref) => how.get(ref));
    if (found.includes("call")) continue;
    if (found.includes("route")) throughRoutes.push(changed[at] ?? "");
    else unreached.push(at);
  }
  const above = new Tracer(graph, memberCalls, tracer.shapes);
  const refs = unreached.flatMap((at) => starts[at]?.refs ?? []);
  await above.trace(
    refs,
    unreached.flatMap((at) => starts[at]?.own ?? []),
  );
  // The test files running each unreached declaration, of these files, by these requests.
  const runBy = (files: Set<string>, requests: ReadonlyMap<string, ReadonlySet<string>>) => {
    const { calls, routes } = unreached.length
      ? tracer.reach(refs, files, handlers(requests, files), true)
      : { calls: new Map<string, Set<string>>(), routes: new Map<string, Set<string>>() };
    return unreached.flatMap((at) => {
      const running = new Set(
        (starts[at]?.refs ?? []).flatMap((ref) => [
          ...(calls.get(ref) ?? []),
          ...(routes.get(ref) ?? []),
        ]),
      );
      return running.size
        ? [
            {
              declaration: changed[at] ?? "",
              tests: closestFirst(tracer, running),
            },
          ]
        : [];
    });
  };
  // The project's other related tests that run what the given ones do not: by a call, or by
  // requesting a route above it.
  const others = new Set([...tracer.tests.keys()].filter((file) => !given.has(file)));
  return {
    changed: unreached.map((at) => changed[at] ?? ""),
    typeOnly,
    runByOthers: runBy(others, requested),
    mayRun: runBy(given, tracer.mayRequest),
    entries: [...above.entries.values()].sort(entryOrder),
    throughRoutes,
    routes: throughRoutes.length ? routes.sort() : [],
    missing: tests.filter((test) => !graph.objectsAt(test).length),
    truncated: unreached.length > 0 && (truncated || above.truncated),
  };
}

// The routes each test file requests: found, or named by one whose requests the map does not read.
function requestedRoutes(tracer: Tracer) {
  const requested = new Map<string, Set<string>>();
  for (const found of [tracer.requests, tracer.mentions])
    for (const [label, files] of found)
      requested.set(label, new Set([...(requested.get(label) ?? []), ...files]));
  return requested;
}

// The handlers of the routes these files request, with the files requesting each.
function routeHandlers(
  tracer: Tracer,
  requests: ReadonlyMap<string, ReadonlySet<string>>,
  files: ReadonlySet<string>,
) {
  const into = new Map<string, Set<string>>();
  for (const [label, requesting] of requests)
    for (const file of requesting)
      if (files.has(file))
        for (const ref of tracer.handlers.get(label) ?? [])
          into.set(ref, (into.get(ref) ?? new Set()).add(file));
  return into;
}

// Test files as the related tests are listed: by rank, then by path.
const closestFirst = (tracer: Tracer, files: Iterable<string>) => {
  const rank = (file: string) => tracer.tests.get(file)?.rank ?? Number.POSITIVE_INFINITY;
  return [...files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
};

// The tests found above these declarations running each, as changedRunBy names them: by a call or
// by requesting a route above it.
function runningEach(tracer: Tracer, refs: readonly string[]) {
  const related = new Set(tracer.tests.keys());
  const { calls, routes } = tracer.reach(
    refs,
    related,
    routeHandlers(tracer, requestedRoutes(tracer), related),
    true,
    true,
  );
  const running = new Map<string, Set<string>>();
  for (const ref of refs)
    running.set(ref, new Set([...(calls.get(ref) ?? []), ...(routes.get(ref) ?? [])]));
  return running;
}

// The related tests running each changed declaration that runs, judged as untestedChanges judges
// the given tests, for all of them at once: callers are followed through test code too, so a test
// is named wherever its code reaches the declaration, whichever other tests it is chosen with.
function changedRunBy(
  tracer: Tracer,
  starts: readonly ChangeStart[],
  changed: readonly string[],
  typeOnly: number,
): MapChangedRunBy {
  const related = new Set(tracer.tests.keys());
  const { calls, routes, truncated } = tracer.reach(
    starts.flatMap((start) => start.refs),
    related,
    routeHandlers(tracer, requestedRoutes(tracer), related),
    true,
    true,
  );
  const files = (by: ReadonlyMap<string, ReadonlySet<string>>, refs: readonly string[]) =>
    new Set(refs.flatMap((ref) => [...(by.get(ref) ?? [])]));
  return {
    changed: starts.map((start, at) => {
      const calling = files(calls, start.refs);
      const requesting = [...files(routes, start.refs)].filter((file) => !calling.has(file));
      return {
        declaration: changed[at] ?? "",
        calls: closestFirst(tracer, calling),
        routes: closestFirst(tracer, requesting),
      };
    }),
    typeOnly,
    truncated,
  };
}

/**
 * What a change check is doing, told as it starts each: updating the map of the working tree,
 * reading the diff, building the base commit's map, tracing what the change reaches, reading the
 * code the report names, and compiling. The base map is built when a step first needs it, after
 * which that step is told again.
 */
export type MapCheckPhase = "MAP" | "DIFF" | "BASE" | "TRACE" | "COMPILE" | "REPORT";

export type MapChangeCheckInput = Readonly<{
  /** The index holding the map of the working tree. */
  index: CodeIndex;
  /** The directory that map was captured from; the diff against the base is read there. */
  project: string;
  /** Where the map was captured from, to find who uses a changed field or type. */
  source: CodeIndexSource;
  /** The map version of that directory as it is now. */
  working: string;
  /** The commit, branch or tag to compare with. */
  base: string;
  /**
   * The built map version of a commit of the same directory, captured with the same options as the
   * working version; the host builds it, since it decides how versions are kept. Called only when
   * the base has something to compare: lines the diff removed or changed, a changed test file's
   * existing tests, a renamed template, or compile errors to tell new from old.
   */
  baseVersion: (commit: string, signal: AbortSignal) => Promise<string>;
  /**
   * Test files in the working tree, by path from the repository root, to judge the change by: the
   * report then names the changed declarations they do not run, and the entry points above those.
   * Only these files count, not the project's other tests.
   */
  tests?: readonly string[];
  /**
   * "json" returns the check as data for a program choosing tests (see MapChangesData), and skips
   * what only a reader acts on: the code requesting routes, copies of existing code and compile
   * errors.
   */
  format?: "text" | "json";
  /** Told as each step of the check starts, for a host showing progress or timing it. */
  phase?: (phase: MapCheckPhase) => void;
  /**
   * A digest of the code running the check. Given, the result is kept with the working version for
   * the next check of the same inputs, and read from there.
   */
  codeDigest?: string;
}>;

/**
 * The check as data, for a program that chooses which tests to run: the changed files, the related
 * tests by rank (0 calls the change ... 4 imports it indirectly), the changed files the map does not
 * analyze, what else it cannot see, and whether the trace stopped at its limits; and, for a program
 * keeping the project's boundaries, the imports and calls between files the change adds or removes.
 */
export type MapChangesData = Readonly<{
  base: string;
  commit: string;
  files: readonly Readonly<{ path: string; basePath?: string; status: MapChangedFile["status"] }>[];
  tests: MapChangeImpact["tests"];
  unmapped: MapChangeImpact["unmapped"];
  /** Where the check itself stopped short, so what it would have found is missing. */
  incomplete: readonly string[];
  checkByHand: readonly string[];
  truncated: boolean;
  /** With test files given, the changed code they do not run. */
  untested?: MapUntestedChanges;
  /** The related tests running each changed declaration: see MapChangedRunBy. */
  runBy: MapChangedRunBy;
  /** The code reading what the change writes to the database: see MapDataImpact. */
  data: MapDataImpact;
  /** How the change alters which files import and call which, for a program keeping boundaries. */
  edges: MapChangeEdges;
}>;

export function mapChangesData(
  changes: MapChanges,
  impact: MapChangeImpact,
  edges: MapChangeEdges,
): MapChangesData {
  return {
    base: changes.base,
    commit: changes.commit,
    files: changes.files.map(({ path, basePath, status }) => ({
      path,
      ...(basePath !== undefined && basePath !== path ? { basePath } : {}),
      status,
    })),
    tests: impact.tests,
    unmapped: impact.unmapped,
    incomplete: impact.incomplete,
    checkByHand: impact.unclear.map(({ text }) => text),
    truncated: impact.truncated,
    ...(impact.untested ? { untested: impact.untested } : {}),
    runBy: impact.runBy,
    data: impact.data,
    edges,
  };
}

/**
 * What the working tree's changes against a base commit affect, as project_check_changes reports
 * it: the changed and removed declarations, the entry points and tests their callers reach, the
 * code requesting affected routes, and what the map cannot see; and the same check as data, for a
 * host that acts on it, such as on the changed code the given tests do not run.
 */
export async function checkMapChanges(
  input: MapChangeCheckInput,
  signal: AbortSignal,
): Promise<{ text: string; data: MapChangesData }> {
  const { index, project, working } = input;
  const phase = input.phase ?? (() => {});
  // The base map is built when first needed, between the steps that need it.
  const baseVersion = async (commit: string, then: MapCheckPhase) => {
    phase("BASE");
    const version = await input.baseVersion(commit, signal);
    phase(then);
    return version;
  };
  const json = input.format === "json";
  phase("DIFF");
  const changes = await readMapChanges(project, input.base, signal, { names: !json });
  await index.ensureIndex(working, signal);
  // The working version and the diff against the commit are all the check reads of the directory:
  // the files git sees are the commit's but for what the diff changed, and the working version
  // holds the content of the untracked ones. A file that changed between the two reads makes a key
  // no later directory has. The text's title names the base as it was written, so the text is kept
  // by that; the data is kept by the commit alone, and names the base as this check was given it.
  const key =
    input.codeDigest === undefined
      ? undefined
      : digestValue({
          operation: "CHECK",
          code: input.codeDigest,
          working,
          base: json ? null : input.base,
          commit: changes.commit,
          changes: changes.digest,
          tests: input.tests ?? null,
          format: input.format ?? "text",
        });
  const kept = key === undefined ? undefined : index.store.checkResult(working, key);
  if (kept) {
    const { data, text } = kept as { data: MapChangesData; text?: string };
    if (text !== undefined) return { data, text };
    const named = { ...data, base: changes.base };
    return { data: named, text: JSON.stringify(named) };
  }
  // The base map tells what the diff removed, and which existing tests it changed.
  const base = changes.files.some(
    (file) =>
      file.basePath !== undefined &&
      (file.baseLines.length || file.baseText !== undefined || file.status === "RENAMED"),
  )
    ? await baseVersion(changes.commit, "TRACE")
    : undefined;
  if (!base) phase("TRACE");
  // The uses of fields and types in one version; what a repository uses too widely to read says
  // little about this change.
  const usesIn =
    (version: string, source: CodeIndexSource): MapShapeReader =>
    async (refs, until) => {
      const found = await index.findUses(
        { version, source, refs, until, maxResults: MAP_REFERENCES_MAX },
        signal,
      );
      return new Map(
        [...found].map(([ref, { uses, complete }]) => [
          ref,
          {
            complete,
            uses: uses.flatMap(({ kind, owner, anchor }) =>
              owner && kind !== "IMPORT_EXPORT"
                ? [{ owner: owner.id, anchor, write: kind === "WRITE" }]
                : [],
            ),
          },
        ]),
      );
    };
  // One deadline for what the check reads on demand, once the maps it reads from exist. Uses come
  // first, as they decide what the trace reaches; the compile has what they leave.
  const until = mapShapeDeadline();
  const links = mapChangeLinks(index.store, working, base, changes.files);
  const views = new MapViewCache();
  const impact = await mapChangeImpact(
    index.store,
    views,
    working,
    base,
    changes,
    links,
    {
      working: usesIn(working, input.source),
      base: usesIn(base ?? working, { ...input.source, kind: "COMMIT", commit: changes.commit }),
    },
    until,
    project,
    input.tests,
  );
  const data = mapChangesData(changes, impact, mapChangeEdges(links));
  let text: string;
  // A git search stopped by its time or output limit says so in place of what it would find.
  let searched = !changes.stranded.failed;
  if (json) text = JSON.stringify(data);
  else {
    phase("REPORT");
    const clients = await mapRouteClients(project, index.store, working, impact, signal);
    searched &&= !clients.failed;
    text = mapChangesText(
      changes,
      impact,
      clients,
      reusable(
        index.store,
        views,
        working,
        await similarCode(index.store, working, base, changes.files, (file) =>
          readFile(path.join(project, file), "utf8").catch(() => undefined),
        ),
      ),
      changes.files.length
        ? await compileBreaks(input, views, changes, base, until, signal, phase, baseVersion)
        : undefined,
    );
  }
  // What a deadline or limit cut short is not kept, as a later check may have the time to read it.
  if (key !== undefined && searched && Date.now() <= until)
    index.store.keepCheckResult(working, key, json ? { data } : { data, text });
  return { text, data };
}

/**
 * Code the diff adds that reads like existing code, with what one copy would import to use the
 * other; copies in packages neither of which imports the other's cannot share code, so they are
 * no reuse missed.
 */
function reusable(
  store: CodeIndexStore,
  views: MapViewCache,
  working: string,
  similar: readonly MapSimilarCode[],
): MapReusableCode[] {
  if (!similar.length) return [];
  const importsFor = mapReuseImports(store, views, working);
  return similar.flatMap((item) => {
    const imports = importsFor(item.path, item.like.path);
    return imports ? [{ ...item, imports }] : [];
  });
}

/**
 * The code and templates outside the tests that request the routes the change reaches through
 * their handlers (the handler itself or one call below it), and the routes it removed whose path
 * no registration keeps.
 */
export async function mapRouteClients(
  project: string,
  store: CodeIndexStore,
  working: string,
  impact: MapChangeImpact,
  signal: AbortSignal,
): Promise<MapRouteClientSearch> {
  const affected = impact.entries.filter(
    (entry) => entry.route && entry.certain && entry.chain.length <= 2,
  );
  if (!affected.length && !impact.removedRoutes.length) return { routes: [] };
  const registrations = routeRegistrations(store, working);
  // A removed route's path is still served when a route with HTTP methods, or the same label,
  // registers it; a class-level prefix with that path alone does not serve it.
  const served = (route: string) =>
    registrations.routes.has(route) ||
    [...registrations.routes].some(
      (other) => !other.startsWith("/") && mapRouteLabel(other).path === mapRouteLabel(route).path,
    );
  const routes = [
    ...affected.map((entry) => ({ route: entry.label, removed: false })),
    ...impact.removedRoutes
      .filter((route) => !served(route))
      .map((route) => ({ route, removed: true })),
  ];
  if (!routes.length) return { routes: [] };
  return routeClients(routes, registrations, git, gitOptions(project, signal));
}

/**
 * What the compiler says the diff broke: the errors on lines the diff left unchanged that the
 * base did not have on such lines, each error counted, as the same text at another place in a file
 * is another error. A context compares with
 * the same configuration's in the base, and only one compiled on both sides says anything: without
 * the base's errors, those it had would look new. Both compile against the packages installed now,
 * so a version the base needed differently is not seen.
 */
async function compileBreaks(
  input: MapChangeCheckInput,
  views: MapViewCache,
  changes: MapChanges,
  base: string | undefined,
  until: number,
  signal: AbortSignal,
  phase: (phase: MapCheckPhase) => void,
  baseVersion: (commit: string, then: MapCheckPhase) => Promise<string>,
): Promise<MapCompileBreaks> {
  const { index, working } = input;
  phase("COMPILE");
  const present = changes.files
    .filter((file) => file.status !== "DELETED")
    .map((file) => file.path);
  const gone = changes.files.flatMap((file) => (file.basePath ? [file.basePath] : []));
  const after = await index.findDiagnostics(
    {
      version: working,
      source: input.source,
      configurations: [
        ...new Set([
          ...index.contextConfigurations(working, present),
          ...(base ? index.contextConfigurations(base, gone) : []),
        ]),
      ],
      until,
    },
    signal,
  );
  const missing = new Set(after.contexts.flatMap((context) => context.missing));
  // A context without a configuration is not compiled here, but its imports still tell.
  const { notInstalled } = views.coverageNotes(index.store, working);
  if (notInstalled.length)
    for (const { source, target, specifier } of views.imports(index.store, working))
      if (target === null && present.includes(source)) {
        const name = mapPackageOf(specifier);
        if (name && notInstalled.includes(name)) missing.add(name);
      }
  const changedAt = changedInWorkingTree(changes.files);
  const onUnchanged = after.contexts.flatMap(({ configPath, errors }) => {
    const unchanged = errors.filter((item) => {
      const file = changedAt.get(item.path);
      return !file || !overlaps(file.lines, item.line, item.line);
    });
    return unchanged.length ? [{ configPath, unchanged }] : [];
  });
  // The base is compiled only for contexts with something to compare, as long as time is left.
  const before =
    onUnchanged.length && Date.now() <= until
      ? await index.findDiagnostics(
          {
            version: base ?? (await baseVersion(changes.commit, "COMPILE")),
            source: { ...input.source, kind: "COMMIT", commit: changes.commit },
            configurations: onUnchanged.map(({ configPath }) => configPath),
            until,
          },
          signal,
        )
      : { contexts: [], unchecked: [] };
  const inBase = changedInBase(changes.files);
  const named = (path: string, item: MapDiagnostic) =>
    `${path}\u0000${item.code}\u0000${item.span}\u0000${item.text}`;
  const compiled = new Map(before.contexts.map((context) => [context.configPath, context.errors]));
  const unchecked = new Set(after.unchecked);
  const errors = new Set<string>();
  for (const { configPath, unchanged } of onUnchanged) {
    const had = compiled.get(configPath);
    if (!had) {
      unchecked.add(configPath);
      continue;
    }
    const known = new Map<string, number>();
    for (const item of had) {
      const file = inBase.get(item.path);
      if (file && overlaps(file.baseLines, item.line, item.line)) continue;
      const name = named(file?.path ?? item.path, item);
      known.set(name, (known.get(name) ?? 0) + 1);
    }
    for (const item of unchanged) {
      const name = named(item.path, item);
      const left = known.get(name) ?? 0;
      if (left) known.set(name, left - 1);
      else errors.add(`${item.path}:${item.line} TS${item.code} ${item.text.split("\n")[0]}`);
    }
  }
  return { errors: [...errors], missing: [...missing].sort(), unchecked: [...unchecked].sort() };
}
