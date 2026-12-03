import { posix } from "node:path";
import type { ZodType } from "zod";
import { ProjectEvidenceError } from "./core";
import { digestValue } from "./digest";
import { validateMapAnalysis } from "./project-map-analysis-validation";
import {
  type MapFacts,
  MapFactsSchema,
  MapReferenceFactsSchema,
  mapFactsAnalysis,
  mapFactsOffset,
  mapReferencePages,
} from "./project-map-facts";
import { MAP_DEPENDENCY_NOT_LOADED } from "./project-map-installed";
import type {
  MapAnalyzerObserver,
  MapLanguage,
  MapLanguageAnalyzer,
  MapLanguageSession,
} from "./project-map-language";
import {
  discoverSwiftToolchain,
  installedSwiftMapResources,
  runMapOperation,
  type SwiftMapResources,
  type SwiftToolchain,
} from "./project-map-process";
import type { MapReferenceBatch, MapReferenceRequest } from "./project-map-reference-types";
import { XCODE_PROJECT, xcodeProject } from "./project-map-swift-xcode";
import type { MapAnalysis, MapWorkerInput } from "./project-map-types";

// Package.swift, and the manifests for particular Swift versions beside it.
const swiftManifest = /(?:^|\/)Package(?:@swift-[\d.]+)?\.swift$/u;
const swiftPackage = /(?:^|\/)Package\.swift$/u;

export const SWIFT_MAP_LANGUAGE: MapLanguage = Object.freeze({
  id: "swift-6.1-map-v2",
  claims: (path: string) => path.endsWith(".swift") && !swiftManifest.test(path),
  reads: (path: string) => swiftManifest.test(path) || XCODE_PROJECT.test(path),
  // A module the compiler loaded is of the toolchain or the SDK; one it could not load, a package.
  importName: (specifier, reason) =>
    reason === "COMPILER_LIBRARY"
      ? "Swift toolchain and SDK"
      : (specifier.split(".", 1)[0] ?? specifier),
  // Swift imports a module: shown as the directory of the file an import of it resolves to.
  importTarget: (path: string) => `${path.slice(0, path.lastIndexOf("/") + 1) || "./"}`,
  create: () => new SwiftMapAnalyzer(),
});

// What every Swift map states about its own reach.
const SWIFT_GAPS = [
  "EXTERNAL_DEPENDENCIES_NOT_LOADED",
  "DYNAMIC_AND_FRAMEWORK_LINKS_REQUIRE_SOURCE_INVESTIGATION",
  "UNMODELED_LANGUAGE_CONSTRUCTS_REQUIRE_SOURCE_INVESTIGATION",
  "DETAILED_REFERENCES_AVAILABLE_ON_DEMAND",
];

type SwiftInput = Omit<MapWorkerInput, "compilerPath">;

// What of a toolchain the facts depend on: the compiler's version, its target and the SDKs.
const toolchainIdentity = (toolchain: SwiftToolchain | undefined) => ({
  swift: toolchain?.version ?? null,
  triple: toolchain?.triple ?? null,
  sdk: toolchain?.sdkPath ?? null,
  sdks: toolchain?.sdks ?? null,
});

// The modules the code imports that were stood in for, neither the package's nor the SDK's.
const unloadedModules = (facts: MapFacts) =>
  [
    ...new Set(
      facts.relations.flatMap((relation) =>
        relation.kind === "IMPORTS" &&
        relation.reason === "DECLARATION_NOT_AVAILABLE" &&
        relation.target
          ? [relation.target.split(".", 1)[0] as string]
          : [],
      ),
    ),
  ].sort();

/** The Swift package's facts as map units; configurations are the manifests read. */
export const swiftMapAnalysis = (
  facts: MapFacts,
  input: SwiftInput,
  configurations: readonly string[],
  toolchain: SwiftToolchain | undefined,
): MapAnalysis =>
  mapFactsAnalysis(facts, input, {
    language: "swift",
    offsets: "UTF8_BYTES",
    ...(input.configPath ? { configPath: input.configPath } : {}),
    configurationFiles: configurations,
    optionsDigest: digestValue(toolchainIdentity(toolchain)),
    gaps: [
      ...(input.configPath ? [] : [{ code: "NO_SWIFT_PACKAGE" }]),
      ...(toolchain ? [] : [{ code: "SWIFT_TOOLCHAIN_UNAVAILABLE" }]),
      // An Xcode target is compiled for its own platform; a package, for this machine.
      {
        code:
          input.configPath && XCODE_PROJECT.test(input.configPath)
            ? "PLATFORM_CONDITIONS_EVALUATED_FOR_TARGET_PLATFORM"
            : "PLATFORM_CONDITIONS_EVALUATED_FOR_HOST",
      },
      ...SWIFT_GAPS.map((code) => ({ code })),
      ...unloadedModules(facts).map((name) => ({ code: MAP_DEPENDENCY_NOT_LOADED, package: name })),
    ],
    typeIssues: "SWIFT_TYPE_CHECK_ISSUES",
    contract:
      "Declares a Swift protocol. This does not establish runtime enforcement or business authority.",
  });

/**
 * Swift through the toolchain's own compiler (Swift 6.1 or later, found on this machine): one map
 * context per Swift package, its targets read from Package.swift, and per Xcode project, its
 * targets read from project.pbxproj; files in neither share an inferred context. Without a
 * toolchain the files are mapped without facts.
 */
export class SwiftMapAnalyzer implements MapLanguageAnalyzer {
  readonly id = SWIFT_MAP_LANGUAGE.id;
  readonly claims = SWIFT_MAP_LANGUAGE.claims;
  readonly reads = SWIFT_MAP_LANGUAGE.reads;
  readonly importName = SWIFT_MAP_LANGUAGE.importName;
  readonly importTarget = SWIFT_MAP_LANGUAGE.importTarget;
  private toolchain?: Promise<SwiftToolchain | undefined>;

  constructor(
    private readonly resources: SwiftMapResources = installedSwiftMapResources(),
    private readonly discover: () => Promise<SwiftToolchain | undefined> = discoverSwiftToolchain,
  ) {}

  // The toolchain is looked for once, when Swift files are first mapped.
  private found(): Promise<SwiftToolchain | undefined> {
    this.toolchain ??= this.discover();
    return this.toolchain;
  }

  // The toolchain a project's Swift files are mapped with: found or not, it decides their facts.
  async environment(paths: readonly string[]): Promise<unknown> {
    if (!paths.some((path) => this.claims(path))) return undefined;
    return toolchainIdentity(await this.found());
  }

  private async operation<T>(
    toolchain: SwiftToolchain,
    input: SwiftInput & { operation: string; [key: string]: unknown },
    schema: ZodType<T>,
    signal: AbortSignal,
    observe?: MapAnalyzerObserver,
  ): Promise<T> {
    const start = performance.now();
    const event = {
      operation: input.operation,
      contextRef: input.contextRef,
      inputFiles: Object.keys(input.files).length,
    };
    observe?.({ ...event, phase: "STARTED" });
    try {
      return await runMapOperation(
        { ...this.resources, compilerPath: toolchain.compilerPath },
        {
          ...input,
          triple: toolchain.triple,
          ...(toolchain.sdkPath ? { sdkPath: toolchain.sdkPath } : {}),
          ...(toolchain.sdks ? { sdks: toolchain.sdks } : {}),
        },
        schema,
        signal,
      );
    } finally {
      observe?.({ ...event, phase: "FINISHED", elapsedMs: performance.now() - start });
    }
  }

  async analyze(session: MapLanguageSession, signal: AbortSignal): Promise<void> {
    const paths = session.readable.map((entry) => entry.path);
    const swiftFiles = paths.filter((path) => this.claims(path));
    const directoryOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
    // Where a file may be compiled: the packages it is in, and the Xcode projects whose targets
    // compile it or whose folders hold it, each scoped by its directory (the project's, beside its
    // .xcodeproj).
    const candidates = new Map<string, { configPath: string; scope: number }[]>();
    const candidate = (path: string, configPath: string, scope: number) => {
      const into = candidates.get(path);
      if (into) into.push({ configPath, scope });
      else candidates.set(path, [{ configPath, scope }]);
    };
    for (const manifest of paths.filter((path) => swiftPackage.test(path))) {
      const directory = directoryOf(manifest);
      for (const path of swiftFiles)
        if (path.startsWith(directory)) candidate(path, manifest, directory.length);
    }
    for (const project of paths.filter((path) => XCODE_PROJECT.test(path))) {
      const directory = directoryOf(directoryOf(project).slice(0, -1));
      const text = session.texts[project];
      const read = text === undefined ? undefined : xcodeProject(text, project, swiftFiles);
      const members = new Set([
        ...(read?.targets.flatMap((target) => target.files) ?? []),
        ...(read?.excluded ?? []),
      ]);
      // A file outside the project's directory is the project's only where nothing else takes it.
      for (const path of members)
        candidate(path, project, path.startsWith(directory) ? directory.length : -1);
    }
    // Each file is compiled in the innermost; where a package and a project share a directory, in
    // the project, whose targets name their files.
    const contextOf = (path: string) => {
      let best: { configPath: string; scope: number } | undefined;
      for (const found of candidates.get(path) ?? [])
        if (
          !best ||
          found.scope > best.scope ||
          (found.scope === best.scope &&
            XCODE_PROJECT.test(found.configPath) &&
            !XCODE_PROJECT.test(best.configPath))
        )
          best = found;
      return best?.configPath;
    };
    const contexts = new Map<string, string[]>();
    for (const path of swiftFiles) {
      const configPath = contextOf(path) ?? "";
      const into = contexts.get(configPath);
      if (into) into.push(path);
      else contexts.set(configPath, [path]);
    }
    if (!contexts.size) return;
    const toolchain = await this.found();
    for (const [configPath, sources] of [...contexts].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    )) {
      if (signal.aborted) throw new ProjectEvidenceError("PROJECT_READ_CANCELLED", true);
      // The package's manifests (Package.swift and those for particular Swift versions), or the
      // Xcode project.
      const configurations = !configPath
        ? []
        : XCODE_PROJECT.test(configPath)
          ? [configPath]
          : paths
              .filter(
                (path) =>
                  swiftManifest.test(path) && posix.dirname(path) === posix.dirname(configPath),
              )
              .sort();
      const files: Record<string, string> = Object.create(null);
      for (const path of [...sources, ...configurations]) {
        const text = session.texts[path];
        if (text === undefined)
          throw new ProjectEvidenceError("PROJECT_MAP_PROTOCOL_INVALID", false);
        files[path] = text;
      }
      const input: SwiftInput = {
        contextRef: digestValue({ analyzer: this.id, configPath: configPath || null }),
        ...(configPath ? { configPath } : {}),
        files,
        inventory: Object.keys(files).sort(),
        syntaxOnly: false,
      };
      const reused = session.reuse(
        input.contextRef,
        { configurations, toolchain: toolchain ?? null },
        Object.keys(files),
      );
      if (reused) {
        session.accept(reused);
        continue;
      }
      const facts: MapFacts = toolchain
        ? await this.operation(
            toolchain,
            { ...input, operation: "BUILD" },
            MapFactsSchema,
            signal,
            session.observe,
          )
        : { files: [], objects: [], relations: [], notes: [], typeErrors: 0 };
      const analysis = swiftMapAnalysis(facts, input, configurations, toolchain);
      validateMapAnalysis(analysis, input);
      session.accept(analysis);
    }
  }

  async references(
    input: SwiftInput,
    references: readonly MapReferenceRequest[],
    signal: AbortSignal,
    observe?: MapAnalyzerObserver,
  ): Promise<MapReferenceBatch> {
    const toolchain = await this.found();
    if (!toolchain) return { pages: references.map(() => null), requiredFiles: [] };
    const files: Record<string, string> = Object.create(null);
    for (const [path, value] of Object.entries(input.files))
      if (this.claims(path) || this.reads(path)) files[path] = value;
    const facts = await this.operation(
      toolchain,
      {
        ...input,
        files,
        operation: "REFERENCES",
        targets: references.map(({ targetPath, symbolStart }) => ({
          path: targetPath,
          offset: mapFactsOffset(input.files[targetPath] ?? "", symbolStart, "UTF8_BYTES"),
        })),
      },
      MapReferenceFactsSchema,
      signal,
      observe,
    );
    return mapReferencePages(facts, files, references, "UTF8_BYTES");
  }
}
