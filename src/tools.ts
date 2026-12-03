import { z } from "zod";
import { MapReferenceKindSchema } from "./project-map-reference-types";
import {
  MapObjectKindSchema,
  MapObjectLocatorSchema,
  MapSearchMatchModeSchema,
  MapSymbolSelectorSchema,
} from "./project-map-types";
import { MAP_DECLARATION_LEGEND, MAP_KINDS_LEGEND, MAP_VIEW_LIMITS } from "./project-map-view";

/** How a host names its own source reading and searching, and how far its reads may reach. */
export type MapToolHost = Readonly<{
  readResult: string;
  textSearch: string;
  readSource: string;
  readReference: string;
  /** Rules for hosts that grant reads by path; empty when the whole project is readable. */
  grantRules: string;
  /** What the project's readable files are called: "grant" or "project". */
  scope: string;
  /** Sentences that open each description, saying when to reach for the tool. */
  lead?: Readonly<{ search: string; explore: string; references: string; check?: string }>;
}>;

/** A coding agent that reads and searches files with its own tools (MCP and the command line). */
export const AGENT_MAP_TOOL_HOST: MapToolHost = Object.freeze({
  readResult: "read its line range in the file",
  textSearch: "search the source text itself for exact text",
  readSource: "Read source at the printed line ranges.",
  readReference: "Read a reference at its line range.",
  grantRules: "",
  scope: "project",
  // Agents reach for grep by habit; these say which questions the map answers in one call.
  lead: {
    explore:
      "Use this instead of grep to answer what calls a function or method, what changing it affects (callers traced up to entry points such as HTTP routes, handlers, jobs and commands), what it calls, and what a directory or file contains: one call returns the callers or callees up to 8 levels deep, with file paths and line numbers, for TypeScript, JavaScript, Go, Python, Java and Swift.",
    search:
      "Use this to find where a function, method, class or type is declared, by name or by words in its name, path or documentation, before exploring its callers with project_explore_map.",
    references:
      "Use this to list every place a declaration is used (calls, imports, re-exports, reads and writes), compiled from current source: more complete than searching for its name.",
    check:
      "Use this once the edits are done, before reporting the work done: it lists what the uncommitted changes affect, from the changed functions up to the HTTP routes, jobs and commands that reach them, plus the existing tests related to them.",
  },
});

export const MAP_TOOL_NAMES = Object.freeze({
  search: "project_search_map",
  explore: "project_explore_map",
  references: "project_find_references",
  check: "project_check_changes",
});

// Views print directories with a trailing slash (src/api/); one given back that way is the same.
export const mapDirectoryPath = (path: string) =>
  path.length > 1 && path.endsWith("/") && !path.endsWith("//") ? path.slice(0, -1) : path;

export const ProjectMapSearchInputSchema = z
  .object({
    path: z.string().default("."),
    query: z.string().min(1).max(256),
    matchMode: MapSearchMatchModeSchema.default("ANY").describe(
      "ANY matches one or more query terms; ALL requires every term; LITERAL matches the complete text literally.",
    ),
    kinds: z.array(MapObjectKindSchema).min(1).max(MapObjectKindSchema.options.length).optional(),
    maxResults: z.number().int().min(1).max(200).default(20),
    offset: z.number().int().nonnegative().default(0),
  })
  .strict();

export const ProjectMapExploreInputSchema = z
  .object({
    path: z
      .string()
      .default(".")
      .describe('"." or a directory for an overview, or a file for its declarations.'),
    name: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe("Declaration name or Container.member in the file, as printed by the map."),
    line: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Start line of a same-named declaration; without name, the declaration containing this line.",
      ),
    direction: z.enum(["INCOMING", "OUTGOING", "BOTH"]).default("BOTH"),
    depth: z
      .number()
      .int()
      .min(1)
      .max(MAP_VIEW_LIMITS.directedDepth)
      .default(1)
      .describe(
        "Relationship hops for a declaration: up to 8 for INCOMING or OUTGOING (for example callers up to entry points), up to 3 for BOTH.",
      ),
    includeTests: z.boolean().default(false),
    includeUnresolved: z.boolean().default(false),
    offset: z.number().int().nonnegative().default(0),
  })
  .strict();

export const ProjectMapCheckInputSchema = z
  .object({
    base: z
      .string()
      .min(1)
      .max(200)
      .default("HEAD")
      .describe(
        "Commit, branch or tag to compare the working tree with (HEAD, so the uncommitted changes, by default; main for a whole branch).",
      ),
    path: z
      .string()
      .optional()
      .describe(
        "A file or directory in the repository to check, when the session works in more than one; the check covers that repository's whole working tree.",
      ),
    tests: z
      .array(z.string().min(1).max(1000))
      .max(200)
      .optional()
      .describe(
        "Test files that should cover the change, such as the ones you wrote for it, as paths are given to the other tools: the report then adds NOT REACHED BY THE GIVEN TESTS, the changed declarations none of them calls or requests through a route, or uses when it is a field or type, with the entry points above them.",
      ),
  })
  // Agents that see the tool without its schema guess arguments (the project root); the check
  // always covers the whole working tree, so unknown ones are dropped rather than refused.
  .strip();

const locatorSchema = MapObjectLocatorSchema.describe(
  "Declaration location: path and UTF-16 start offset; include kind to distinguish declarations at the same offset.",
);
// A declaration is selected as project_explore_map selects it: its file in path, name and line.
export const mapReferencesInputSchema = (host: MapToolHost) =>
  z
    .object({
      path: z
        .string()
        .min(1)
        .optional()
        .describe("The file declaring it, as for project_explore_map."),
      name: MapSymbolSelectorSchema.shape.name
        .optional()
        .describe("Declaration name or Container.member in the file, as printed by the map."),
      line: MapSymbolSelectorSchema.shape.line.describe("Start line of a same-named declaration."),
      entityRef: z.string().min(1).max(128).optional(),
      locator: locatorSchema.optional(),
      within: z
        .string()
        .default(".")
        .describe(
          `Only usages in this file or directory; compiler inputs and declarations may lie elsewhere in the ${host.scope}.`,
        ),
      kinds: z
        .array(MapReferenceKindSchema)
        .min(1)
        .max(MapReferenceKindSchema.options.length)
        .optional(),
      maxResults: z.number().int().min(1).max(200).default(20),
      cursor: z.string().max(2048).optional(),
    })
    .strict()
    .refine(
      (input) =>
        [input.name, input.entityRef, input.locator].filter((value) => value !== undefined)
          .length === 1 &&
        (input.name === undefined) === (input.path === undefined && input.line === undefined),
      "Select the declaration with path and name (and line when names repeat), as for project_explore_map, or with an entityRef or locator alone.",
    );

export const mapToolDescriptions = (host: MapToolHost) => {
  const lead = (tool: keyof NonNullable<MapToolHost["lead"]>) =>
    host.lead?.[tool] ? `${host.lead[tool]} ` : "";
  return Object.freeze({
    search: `${lead("search")}Find declarations and files whose names, paths or source documentation match query terms. ANY (default) matches any term, ALL requires every term, LITERAL matches the exact text. Results are ranked by relevance and grouped by file with the declaration name, kind, 1-based line range and matched fields (${MAP_KINDS_LEGEND}). Zoom into a result with project_explore_map({path,name}) or ${host.readResult}. This is not a full-text search and does not prove absence; ${host.textSearch}. Continue with offset and unchanged conditions.`,
    explore: `${lead("explore")}Read the static project map, zooming from the whole project to one declaration. path "." or a directory lists modules, module imports, external packages and its files: with exported declarations when the listing is small, as file names and line counts by directory when larger, and as modules only when very large. Start here to see what exists before searching or reading. A file path lists its declarations and members, imports, importers and top-level statements. A file path with name (or Container.member), optionally narrowed by its start line, or with a line alone, shows that declaration's calls, callers (including uses as a value), writes, heritage, decorators and members, aggregated per related declaration with @line sites; closures and locals are folded into their named container. depth also expands the related declarations hop by hop: up to 8 in one direction, which traces callers up to entry points (INCOMING) or callees down (OUTGOING), and up to 3 for BOTH. To find what a change affects, select the declaration with direction INCOMING and a depth up to 8, continue from any NOT EXPANDED declarations the view names, then confirm the entry points in source. Test files and standard-library call targets are hidden and counted by default; includeTests and includeUnresolved show them. Views use ${MAP_KINDS_LEGEND}. In a declaration view, ${MAP_DECLARATION_LEGEND} ${host.readSource} The map is static: trace stops, possible callers by name, framework wiring and unresolved targets need source reading, and a missing relationship does not prove absence. When a page reports more entries, continue with offset and otherwise unchanged arguments.`,
    check: `${lead("check")}Compares the working tree with a commit (HEAD by default, so uncommitted and untracked changes), finds the declarations the diff changed, removed or renamed, and follows their callers, and the code using a field or type, up to 8 levels. It reports, conclusion first: AFFECTED ENTRY POINTS reached through resolved calls, each route with its HTTP methods and full path, the chain to the change and whether the diff changed its registration; POSSIBLY AFFECTED ones reached only through a call on an interface or base member, or through code that uses a changed field or type; REQUESTED BY, the code and templates outside the tests that request the path of a route whose handler the change reaches or a route it removed, found by text; EXISTING TESTS CHANGED, the tests that existed before the diff and whose code it changed or removed; SHARED BY, when tests reach the changed code through more than one area (package or module), so a change meant for one feature may change others; NAMES STILL USED ELSEWHERE, environment variables and configuration keys the diff removed from a file that other files still read or set, found by text; NEW MODULE DEPENDENCIES, imports between the modules of the project overview that the base did not have, and those that make two modules depend on each other, for you to judge against the project's layers; NEW COMPILE ERRORS, what the compiler reports on lines the diff left unchanged and did not report before, in code a tsconfig covers; PACKAGES NOT FOUND, packages the changed code needs that are not installed in this directory, whose types the trace then lacks; EXISTING CODE LIKE THE NEW CODE, declarations the diff adds whose code reads almost the same as code the project already has; LEFT WITHOUT CALLERS, declarations whose last callers outside the tests the diff removed or changed, and that nothing extends, implements, overrides or wires with a decorator; CHECK BY HAND for what a static map cannot follow (changed configuration, templates, migrations or dependency files, changed registrations of routes not listed above, declarations with no callers, calls by name on receivers of unknown type); and RELATED TESTS, closest first, the existing test files the diff changed, that call or use the changed code, request a route it reaches, may request one through a path the map does not work out, spell out a stretch of such a route's path in their text, may call it through a receiver of unknown type or through a test support file beside or above them, import a changed file, are named for its module or sit beside it; given tests, NOT REACHED BY THE GIVEN TESTS, the changed declarations none of them calls or requests through a route, or uses when it is a field or type, with the entry points above them, the other tests of the project that run them, and those the given tests may run through a request whose path the map does not work out. It does not run or write tests: run the related ones if the change needs verifying; a failing or rewritten test of a feature the request is not about means the change leaked, so restore the test and narrow the change; a new dependency that runs against the layers or closes a cycle means moving what both modules need down rather than importing upward; new code like existing code means using the existing code, removing the old if the new replaces it, or having the existing code use the new where it is the one that can, unless the two are meant to differ, and changing existing code only where it is part of the task while telling the user of the rest; code left without callers means deleting it, with the tests that only test it, when the change replaced it; call it once when the edits are done; and confirm the entry points in source, since an empty list does not prove a change safe.`,
    references: `${lead("references")}Compute usages of a mapped declaration from current source, including aliases, re-exports and non-call references. Select it as project_explore_map does, with path (its file) and name as printed by project_explore_map or project_search_map, and line (its start line) when names repeat; or with an entityRef or locator {path,start,kind}. Broader and more expensive than the cached callers in project_explore_map; file or unsupported declarations may lack a reference target. within and kinds filter usage locations before paging. ${host.grantRules}objects contains compact declarations; targetRef and reference ownerRef identify them. ${host.readReference} An UNRESOLVED reference is code the compiler could not resolve that names it (as where a type of a dependency that is not loaded is used): read it to tell whether it means this declaration. A file that several compiler contexts read (such as packages of one workspace) lists its references once per context, each with that context's configPath. Continue with nextCursor and unchanged conditions, including after an empty partial page. Filtered exhaustion and missing results do not prove absence.`,
  });
};
