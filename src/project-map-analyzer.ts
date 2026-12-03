import {
  type MapContextRecord,
  MapReplayConflict,
  type MapStoredContext,
} from "./code-index-store";
import { ProjectEvidenceError, type ProjectEvidenceRevisionFileEntryV1 } from "./core";
import { digestValue } from "./digest";
import { mapInstalledDigest } from "./project-map-installed";
import {
  MAP_LANGUAGES,
  type MapAnalyzerObserver,
  type MapInstalled,
  type MapLanguageAnalyzer,
  mapAnalyzerSuite,
} from "./project-map-language";
import type { MapReferenceBatch, MapReferenceRequest } from "./project-map-reference-types";
import type { ProjectMapSourceReader } from "./project-map-source";
import type {
  MapAnalysis,
  MapBuildCoverage,
  MapContext,
  MapWorkerInput,
} from "./project-map-types";

/**
 * A previous map of the same project scope. A context whose inputs are unchanged is replayed: its
 * record comes from the parent and the version lists the parent's units of the files it
 * contributed to, so its facts are neither analyzed nor stored again. A language may also
 * analyze only part of a context from the state it kept, and link the parent's units of the
 * other files.
 */
export type MapParent = Readonly<{
  version: string;
  /** Content digests of its text entries by path. */
  entries: ReadonlyMap<string, string>;
  contexts: ReadonlyMap<string, MapStoredContext>;
  /**
   * A context's record, gaps and parsed files, without facts, the state its language kept and the
   * files it has facts in.
   */
  shell(
    contextRef: string,
  ): Readonly<{ analysis: MapAnalysis; state?: unknown; paths?: readonly string[] }>;
  /** The state a context's language kept, if any. */
  state(contextRef: string): unknown;
  /** What a language kept of the whole build, if anything. */
  kept(language: string): unknown;
  /** Receives the files whose units the analysis links, once it is complete and consistent. */
  link(paths: readonly string[]): void;
}>;

const contextFiles = (context: MapContext) => [
  ...context.inputFiles,
  ...context.configurationFiles,
  ...(context.workspace?.configurationFiles ?? []),
];

// The code a context takes in and the files it parsed. Configuration several contexts read gives
// them no facts in common.
const codeFiles = (
  context: MapContext,
  parsedFiles: readonly string[],
  claims: (path: string) => boolean,
) => [...context.inputFiles.filter(claims), ...parsedFiles];

/**
 * The parent's contexts whose files all have the same texts, among contexts that hold no fact file
 * in common, directly or through others, with a context that changed: those are replayed or
 * analyzed together, so the objects that several of them stage are deduplicated as a full analysis
 * would. A fact file is code a context takes in, or a file it parsed or has facts in.
 */
function replayableContexts(
  parent: MapParent,
  digests: ReadonlyMap<string, string>,
  claims: (path: string) => boolean,
) {
  const factFiles = new Map<string, ReadonlySet<string>>();
  const sharing = new Map<string, Set<string>>();
  const analyzed = new Set<string>();
  for (const [ref, { context }] of parent.contexts) {
    const { analysis, paths } = parent.shell(ref);
    const files = new Set([...codeFiles(context, analysis.parsedFiles, claims), ...(paths ?? [])]);
    factFiles.set(ref, files);
    for (const path of files) {
      const refs = sharing.get(path) ?? new Set<string>();
      refs.add(ref);
      sharing.set(path, refs);
    }
    // A context stored before its files were recorded is analyzed again.
    if (
      !paths ||
      !contextFiles(context).every(
        (path) => digests.get(path) !== undefined && digests.get(path) === parent.entries.get(path),
      )
    )
      analyzed.add(ref);
  }
  // The set grows as it is walked, so this reaches contexts through others.
  for (const ref of analyzed)
    for (const path of factFiles.get(ref) ?? [])
      for (const other of sharing.get(path) ?? []) analyzed.add(other);
  const replayable = new Set([...parent.contexts.keys()].filter((ref) => !analyzed.has(ref)));
  return { replayable, sharing, factFiles };
}

const invalidParent = (): never => {
  throw new ProjectEvidenceError("PROJECT_EVIDENCE_STORE_CORRUPT", false);
};

const factPaths = (analysis: MapAnalysis) => [
  ...analysis.objects.map((object) => object.anchor.path),
  ...analysis.relations.map((relation) => relation.anchor.path),
  ...analysis.notes.map((note) => note.anchor.path),
];

const emptyAnalysis = (): MapAnalysis => ({
  contexts: [],
  objects: [],
  relations: [],
  notes: [],
  gaps: [],
  parsedFiles: [],
  requiredFiles: [],
});

/**
 * Runs the language analyzers a revision needs and stages their units as one map. A language
 * runs only when the revision holds a file it claims; every other admitted file is inventoried.
 */
export class ProjectMapAnalyzer {
  readonly id: string;

  constructor(
    private readonly languages: readonly MapLanguageAnalyzer[] = MAP_LANGUAGES.map((language) =>
      language.create(),
    ),
    private readonly observe?: MapAnalyzerObserver,
  ) {
    this.id = mapAnalyzerSuite(languages);
  }

  private claims(path: string) {
    return this.languages.some((language) => language.claims(path));
  }

  /**
   * What a map of these files resolves their types against beside them: the packages installed
   * where they find them, and what each language's analysis depends on outside the project.
   */
  async installed(root: string, paths: readonly string[]): Promise<string> {
    const environments: [string, unknown][] = [];
    for (const language of this.languages) {
      const environment = await language.environment?.(paths);
      if (environment !== undefined) environments.push([language.id, environment]);
    }
    return digestValue({ packages: mapInstalledDigest(root, paths), environments });
  }

  // A context holds one language's code, so its requests are that language's.
  async references(
    input: Omit<MapWorkerInput, "compilerPath">,
    references: readonly MapReferenceRequest[],
    signal: AbortSignal,
    until?: number,
  ): Promise<MapReferenceBatch> {
    const [first] = references;
    const language = first && this.languages.find((item) => item.claims(first.targetPath));
    return language?.references
      ? language.references(input, references, signal, this.observe, until)
      : { pages: references.map(() => null), requiredFiles: [] };
  }

  // A context's compiler diagnostics, undefined for a language without a compiler to ask.
  diagnostics(input: Omit<MapWorkerInput, "compilerPath">, path: string, signal: AbortSignal) {
    return this.languages
      .find((language) => language.claims(path))
      ?.diagnostics?.(input, signal, this.observe);
  }

  async analyze(
    reader: ProjectMapSourceReader,
    entries: readonly ProjectEvidenceRevisionFileEntryV1[],
    installed: MapInstalled,
    signal: AbortSignal,
    consume: (unit: MapAnalysis, record: MapContextRecord) => void,
    keep: (language: string, state: Readonly<Record<string, unknown>>) => void,
    parent?: MapParent,
  ): Promise<MapBuildCoverage> {
    const result: MapBuildCoverage = {
      gaps: [{ code: "MAP_COVERS_ADMITTED_SCOPE_AND_POLICY_ONLY" }],
      parsedFiles: [],
    };
    const parsed = new Set<string>();
    const text = entries.filter((entry) => entry.state === "TEXT");
    // Each code file has one language; a second claim would analyze it twice.
    if (
      text.some(
        (entry) => this.languages.filter((language) => language.claims(entry.path)).length > 1,
      )
    )
      throw new ProjectEvidenceError("PROJECT_MAP_PARSER_CONFIGURATION_INVALID", false);
    const running = this.languages.filter((language) =>
      text.some((entry) => language.claims(entry.path)),
    );
    const readableBy = (language: MapLanguageAnalyzer) =>
      text.filter((entry) => language.claims(entry.path) || language.reads(entry.path));
    const readable = text.filter((entry) =>
      running.some((language) => language.claims(entry.path) || language.reads(entry.path)),
    );
    const configurationInputs = new Set<string>();
    const digests = new Map<string, string>();
    for (const entry of entries)
      if (entry.contentDigest) digests.set(entry.path, entry.contentDigest);
    const claims = (path: string) => this.claims(path);
    const { replayable, sharing, factFiles } = parent
      ? replayableContexts(parent, digests, claims)
      : {
          replayable: new Set<string>(),
          sharing: new Map<string, Set<string>>(),
          factFiles: new Map<string, ReadonlySet<string>>(),
        };
    const requests = new Map<string, string>();
    const states = new Map<string, unknown>();
    // The files each replayed context has facts in, and those a context analyzed in part links.
    const replayed = new Map<string, readonly string[]>();
    const linked = new Set<string>();
    // Files of the contexts analyzed (a context analyzed in part: the files it staged facts for),
    // and every file with facts staged.
    const analyzedFiles = new Set<string>();
    const stagedPaths = new Set<string>();
    const requestDigest = (request: unknown, files: readonly string[]) =>
      digestValue({ request, files: files.map((path) => [path, digests.get(path) ?? null]) });
    const replaysDigest = (contextRef: string, digest: string) =>
      parent !== undefined &&
      replayable.has(contextRef) &&
      parent.contexts.get(contextRef)?.requestDigest === digest;
    const replays = (contextRef: string, request: unknown, files: readonly string[]) =>
      replaysDigest(contextRef, requestDigest(request, files));
    const reuse = (contextRef: string, request: unknown, files: readonly string[]) => {
      const digest = requestDigest(request, files);
      requests.set(contextRef, digest);
      if (!parent || !replaysDigest(contextRef, digest)) return undefined;
      const { analysis, state, paths } = parent.shell(contextRef);
      if (!paths) return invalidParent();
      if (state !== undefined) states.set(contextRef, state);
      replayed.set(contextRef, paths);
      this.observe?.({
        operation: "REUSE",
        phase: "FINISHED",
        contextRef,
        inputFiles: analysis.contexts[0]?.inputFiles.length ?? 0,
      });
      return analysis;
    };
    const previous = (contextRef: string) => {
      if (!parent?.contexts.has(contextRef)) return undefined;
      const state = parent.state(contextRef);
      return state === undefined ? undefined : { state, digests: parent.entries };
    };
    const decode = (value: Readonly<{ content?: Buffer }> | undefined) => {
      if (!value?.content) throw new ProjectEvidenceError("PROJECT_MAP_SOURCE_CHANGED", true);
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value.content);
    };
    const read = async (entry: ProjectEvidenceRevisionFileEntryV1) =>
      decode(await reader.read(entry));
    // Read together, as the capture reads; the texts keep the admission order.
    const contents = (await reader.readAll(readable)).map(decode);
    const unitTexts: Record<string, string> = Object.create(null);
    for (const [index, entry] of readable.entries())
      unitTexts[entry.path] = contents[index] as string;
    const objectRoles = new Map<string, boolean>();
    let relationCount = 0;
    const accept = (
      analysis: MapAnalysis,
      options?: Readonly<{ state?: unknown; linked?: readonly string[] }>,
    ) => {
      if (analysis.requiredFiles.length)
        throw new ProjectEvidenceError("PROJECT_MAP_CONTEXT_INCOMPLETE", false);
      const ref = analysis.contexts[0]?.ref ?? "";
      if (options?.linked?.length) {
        if (!parent || analysis.contexts.length !== 1) return invalidParent();
        for (const path of options.linked) linked.add(path);
        this.observe?.({
          operation: "LINK",
          phase: "FINISHED",
          contextRef: ref,
          inputFiles: options.linked.length,
        });
      }
      if (options?.state !== undefined) states.set(ref, options.state);
      analysis.objects = analysis.objects.filter((object) => {
        const previous = objectRoles.get(object.id);
        const primary = object.contextRole !== "DEPENDENCY";
        if (previous !== undefined && (previous || !primary)) return false;
        objectRoles.set(object.id, primary);
        return true;
      });
      relationCount += analysis.relations.length;
      this.observe?.({
        operation: "BUILD",
        phase: "STAGED",
        contextRef: analysis.contexts[0]?.ref ?? "",
        inputFiles: analysis.contexts[0]?.inputFiles.length ?? 0,
        objects: objectRoles.size,
        relations: relationCount,
      });
      for (const file of analysis.parsedFiles) parsed.add(file);
      const staged = factPaths(analysis);
      for (const path of staged) stagedPaths.add(path);
      for (const context of analysis.contexts) {
        for (const file of context.configurationFiles) configurationInputs.add(file);
        if (!replayed.has(context.ref))
          for (const file of options?.linked?.length
            ? staged
            : codeFiles(context, analysis.parsedFiles, claims))
            analyzedFiles.add(file);
      }
      for (const gap of analysis.gaps) result.gaps.push(gap);
      const requestDigest = requests.get(ref);
      const state = states.get(ref);
      consume(analysis, {
        ...(requestDigest ? { requestDigest } : {}),
        ...(state !== undefined ? { state } : {}),
        paths: replayed.get(ref) ?? [...new Set([...staged, ...(options?.linked ?? [])])].sort(),
      });
    };
    for (const language of running) {
      const own = readableBy(language);
      const texts: Record<string, string> = Object.create(null);
      for (const entry of own) texts[entry.path] = unitTexts[entry.path] as string;
      await language.analyze(
        {
          entries,
          installed,
          readable: own,
          texts,
          read,
          accept,
          reuse,
          replays,
          previous,
          configuration: (path) => configurationInputs.add(path),
          kept: parent?.kept(language.id),
          keep: (state) => keep(language.id, state),
          observe: this.observe,
        },
        signal,
      );
    }

    const contextRef = digestValue({ analyzer: this.id, purpose: "FILE_INVENTORY" });
    const files = emptyAnalysis();
    files.contexts.push({
      ref: contextRef,
      mode: "SYNTAX_ONLY",
      optionsDigest: digestValue({ purpose: "FILE_INVENTORY" }),
      inputFiles: [],
      configurationFiles: [],
    });
    for (const entry of entries) {
      if (parsed.has(entry.path)) continue;
      if (entry.state === "TEXT")
        files.objects.push({
          id: digestValue({ contextRef, path: entry.path }),
          contextRef,
          kind: /(?:^|\/)package\.json$/u.test(entry.path)
            ? "PACKAGE"
            : configurationInputs.has(entry.path)
              ? "CONFIG"
              : "FILE",
          name: entry.path,
          exported: false,
          anchor: { path: entry.path, startLine: 1, endLine: 1, start: 0, end: 0 },
          language: entry.path.split(".").at(-1) ?? "unknown",
          parsing: configurationInputs.has(entry.path)
            ? "CONFIGURATION_INPUT"
            : this.claims(entry.path)
              ? "NOT_PARSED"
              : "NOT_ANALYZED",
        });
      if (configurationInputs.has(entry.path) && entry.state === "TEXT") continue;
      result.gaps.push({
        code:
          entry.state !== "TEXT"
            ? entry.state
            : this.claims(entry.path)
              ? "NOT_IN_PARSED_CONTEXT"
              : "LANGUAGE_NOT_ANALYZED",
        path: entry.path,
      });
    }
    if (files.objects.length) accept(files);

    if (parent && (replayed.size || linked.size)) {
      for (const ref of replayed.keys())
        for (const path of factFiles.get(ref) ?? invalidParent())
          if (
            analyzedFiles.has(path) ||
            [...(sharing.get(path) ?? [])].some((other) => !replayed.has(other))
          )
            throw new MapReplayConflict();
      for (const paths of replayed.values()) for (const path of paths) linked.add(path);
      for (const path of linked)
        if (analyzedFiles.has(path) || stagedPaths.has(path)) throw new MapReplayConflict();
      parent.link([...linked]);
    }
    result.parsedFiles = [...parsed].sort();
    return result;
  }
}
