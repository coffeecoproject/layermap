import type { ProjectEvidenceRevisionFileEntryV1 } from "./core";
import { GO_MAP_LANGUAGE } from "./project-map-language-go";
import { JAVA_MAP_LANGUAGE } from "./project-map-language-java";
import { PYTHON_MAP_LANGUAGE } from "./project-map-language-python";
import { SQL_MAP_LANGUAGE } from "./project-map-language-sql";
import { SWIFT_MAP_LANGUAGE } from "./project-map-language-swift";
import { TYPESCRIPT_MAP_LANGUAGE } from "./project-map-language-typescript";
import type {
  MapDiagnostics,
  MapReferenceBatch,
  MapReferenceRequest,
} from "./project-map-reference-types";
import type { MapParserTiming } from "./project-map-timing";
import type { MapAnalysis, MapRelation, MapWorkerInput } from "./project-map-types";

export type MapAnalyzerEvent = Readonly<{
  operation: string;
  phase: "STARTED" | "FINISHED" | "STAGED" | "MEASURED";
  contextRef: string;
  inputFiles: number;
  elapsedMs?: number;
  objects?: number;
  relations?: number;
  timing?: MapParserTiming;
}>;
export type MapAnalyzerObserver = (event: MapAnalyzerEvent) => void;

/** The project's directory, whose installed packages a compiler may read, and what they are. */
export type MapInstalled = Readonly<{ directory: string; digest: string }>;

/** One language's share of an analysis run. Accepted units are staged for the whole map. */
export type MapLanguageSession = Readonly<{
  /** Every admitted entry of the revision, analyzed or not. */
  entries: readonly ProjectEvidenceRevisionFileEntryV1[];
  installed: MapInstalled;
  /** The text entries this language claims or reads, in admission order. */
  readable: readonly ProjectEvidenceRevisionFileEntryV1[];
  texts: Readonly<Record<string, string>>;
  read(entry: ProjectEvidenceRevisionFileEntryV1): Promise<string>;
  /**
   * Stages a context's analysis. `state` is what the language keeps for the next build of the
   * context; `linked` lists files whose facts the analysis left out because the previous map's
   * stand: the new map lists that map's stored units for them.
   */
  accept(
    analysis: MapAnalysis,
    options?: Readonly<{ state?: unknown; linked?: readonly string[] }>,
  ): void;
  /**
   * The previous map's record of a context, for an analysis of only what changed: the state the
   * language kept for it and the content digests of the files that map was built from.
   */
  previous(
    contextRef: string,
  ): Readonly<{ state: unknown; digests: ReadonlyMap<string, string> }> | undefined;
  /**
   * Before a context is analyzed: the previous map's analysis of it when the request (everything
   * the analysis reads besides file texts) and the texts of the given files are the same, and so
   * are the texts of every file it and the contexts holding code in common with it read. The caller
   * accepts the returned analysis instead of analyzing; otherwise it analyzes and accepts the
   * result.
   */
  reuse(contextRef: string, request: unknown, files: readonly string[]): MapAnalysis | undefined;
  /** Whether `reuse` would return the previous map's analysis, without recording anything. */
  replays(contextRef: string, request: unknown, files: readonly string[]): boolean;
  /** Marks a readable file as configuration input rather than an unanalyzed file. */
  configuration(path: string): void;
  /** What the language kept of the build of the previous map, if it kept anything. */
  kept: unknown;
  /** Keeps a JSON object of this build for the next build that starts from this map. */
  keep(state: Readonly<Record<string, unknown>>): void;
  observe?: MapAnalyzerObserver;
}>;

export type MapLanguageClaim = Readonly<{
  /**
   * Analyzer identity; changing what the analyzer produces changes the id. That includes its
   * compiler diagnostics and references, whose results are stored by the id.
   */
  id: string;
  /** Code files this language analyzes. */
  claims(path: string): boolean;
  /** Further files the language reads as configuration when it runs. */
  reads(path: string): boolean;
  /**
   * Whether the map reads the requests this language's tests send (ROUTE_REQUEST notes): where it
   * does not, a test's text naming a route's path is all that says it requests the route.
   */
  readsRequests?: boolean;
  /** The package an unresolved import specifier names, for dependency listings, given why. */
  importName?(specifier: string, reason: NonNullable<MapRelation["unresolvedReason"]>): string;
  /** What an import of this file imports, when that is more than the file (such as a package). */
  importTarget?(path: string): string;
}>;

export interface MapLanguageAnalyzer extends MapLanguageClaim {
  analyze(session: MapLanguageSession, signal: AbortSignal): Promise<void>;
  /**
   * What the analysis of these files depends on outside the project, such as the compiler found
   * on this machine: a map stands for them only while it is the same. Undefined for none.
   */
  environment?(paths: readonly string[]): Promise<unknown>;
  /** Reads every request in one compile of the context, or as many as the deadline leaves. */
  references?(
    input: Omit<MapWorkerInput, "compilerPath">,
    references: readonly MapReferenceRequest[],
    signal: AbortSignal,
    observe?: MapAnalyzerObserver,
    until?: number,
  ): Promise<MapReferenceBatch>;
  /** What the language's compiler says is wrong in a context, for a language that has one. */
  diagnostics?(
    input: Omit<MapWorkerInput, "compilerPath">,
    signal: AbortSignal,
    observe?: MapAnalyzerObserver,
  ): Promise<MapDiagnostics>;
}

export type MapLanguage = MapLanguageClaim & Readonly<{ create(): MapLanguageAnalyzer }>;

/** The languages the product analyzes. */
export const MAP_LANGUAGES: readonly MapLanguage[] = Object.freeze([
  TYPESCRIPT_MAP_LANGUAGE,
  GO_MAP_LANGUAGE,
  PYTHON_MAP_LANGUAGE,
  JAVA_MAP_LANGUAGE,
  SWIFT_MAP_LANGUAGE,
  SQL_MAP_LANGUAGE,
]);

export const mapAnalyzerSuite = (languages: readonly Pick<MapLanguageClaim, "id">[]) =>
  languages
    .map((language) => language.id)
    .sort()
    .join("+");

/** Identity of the registered analyzer suite, recorded with every map version. */
export const PROJECT_MAP_ANALYZER = mapAnalyzerSuite(MAP_LANGUAGES);

export const mapCodePath = (path: string) =>
  MAP_LANGUAGES.some((language) => language.claims(path));

const languageOf = (path: string) => MAP_LANGUAGES.find((language) => language.claims(path));

/** Whether the map reads the requests a test file of this path sends. */
export const mapReadsRequests = (path: string) => languageOf(path)?.readsRequests === true;

/** The id of the language that claims a path, if any. */
export const mapLanguageOf = (path: string) => languageOf(path)?.id;

// Package names as npm uses them: a scope and name, or the first path segment.
const npmPackage = (specifier: string) => {
  if (specifier.startsWith("node:")) return "node:*";
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
};

/** The external package an import names, by the conventions of the importing file's language. */
export const mapExternalImport = (
  sourcePath: string,
  specifier: string,
  reason: NonNullable<MapRelation["unresolvedReason"]>,
) => languageOf(sourcePath)?.importName?.(specifier, reason) ?? npmPackage(specifier);

/** How an import that resolved to a file is shown: the file, or its package. */
export const mapImportTarget = (path: string) => languageOf(path)?.importTarget?.(path) ?? path;
