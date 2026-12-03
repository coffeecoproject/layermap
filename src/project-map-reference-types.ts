import { z } from "zod";
import type { CodeIndexSource } from "./code-index-types";
import type { MapQueryOutputBudget } from "./project-map-query-page";
import {
  MapAnchorSchema,
  type MapExploreInput,
  MapGapSchema,
  type MapObject,
  MapObjectSchema,
} from "./project-map-types";

export const MapReferenceKindSchema = z.enum([
  "DECLARATION",
  "CALL",
  "WRITE",
  "READ",
  "IMPORT_EXPORT",
  "REFERENCE",
  // Code the compiler could not resolve names it there, as where it uses a type of a dependency
  // that is not loaded: it may mean this declaration, or another of its name.
  "UNRESOLVED",
]);
export const MapReferenceSchema = z
  .object({
    anchor: MapAnchorSchema,
    kind: MapReferenceKindSchema,
  })
  .strict();
export type MapReference = z.infer<typeof MapReferenceSchema>;
export type MapDiagnosticsInput = Readonly<{
  version: string;
  source: CodeIndexSource;
  /** The configurations of the contexts to compile. */
  configurations: readonly string[];
  until: number;
}>;
export const MapDiagnosticSchema = z
  .object({
    path: z.string(),
    line: z.number().int().positive(),
    code: z.number().int(),
    text: z.string(),
    span: z.string(),
  })
  .strict();
export type MapDiagnostic = z.infer<typeof MapDiagnosticSchema>;
export const MapDiagnosticsSchema = z
  .object({
    diagnostics: z.array(MapDiagnosticSchema),
    /** Packages the compile could not find. */
    missing: z.array(z.string()),
    requiredFiles: z.array(z.string()),
  })
  .strict();
export type MapDiagnostics = z.infer<typeof MapDiagnosticsSchema>;
/** The most references a request may ask of one declaration at a time. */
export const MAP_REFERENCES_MAX = 1000;
export const MapReferencePageSchema = z
  .object({
    references: z.array(MapReferenceSchema).max(MAP_REFERENCES_MAX),
    nextOffset: z.number().int().nonnegative().optional(),
  })
  .strict();
export type MapReferencePage = z.infer<typeof MapReferencePageSchema>;
/**
 * What one compile of a context found: a page for each request in order, null where the request
 * names no declaration to follow. It stops short of the last requests when a deadline passed.
 */
export const MapReferenceBatchSchema = z
  .object({
    pages: z.array(MapReferencePageSchema.nullable()),
    requiredFiles: z.array(z.string()),
  })
  .strict();
export type MapReferenceBatch = z.infer<typeof MapReferenceBatchSchema>;
export type MapReferenceRequest = Readonly<{
  targetPath: string;
  symbolStart: number;
  offset: number;
  maxResults: number;
  path?: string;
  kinds?: readonly z.infer<typeof MapReferenceKindSchema>[];
}>;
// The declaration is selected as the map's views select it, by its file, name and start line; or by
// an entityRef or locator. within filters where its usages are.
export type MapReferenceInput = Readonly<{
  version: string;
  source: CodeIndexSource;
  path?: string;
  name?: string;
  line?: number;
  entityRef?: string;
  locator?: MapExploreInput["locator"];
  maxResults: number;
  cursor?: string;
  allowedPathPrefixes?: readonly string[];
  within?: string;
  kinds?: readonly z.infer<typeof MapReferenceKindSchema>[];
  outputBudget?: MapQueryOutputBudget;
}>;
/** The uses of many declarations of one version, read by the context each is in. */
export type MapUsesInput = Readonly<{
  version: string;
  source: CodeIndexSource;
  refs: readonly string[];
  /** When to stop reading more; a compile under way finishes its first declaration. */
  until: number;
  maxResults: number;
}>;
/** What was found of each declaration; complete is false when any of its uses went unread. */
export type MapUses = ReadonlyMap<
  string,
  Readonly<{
    uses: readonly (MapReference & Readonly<{ owner?: MapObject }>)[];
    complete: boolean;
  }>
>;
export const MapReferenceResultSchema = z
  .object({
    evidenceUse: z.literal("NAVIGATION_ONLY"),
    freshness: z.literal("MAP_NOT_CONTINUOUSLY_UPDATED"),
    sourceVerification: z.literal("READ_SOURCE_BEFORE_RELYING_ON_LOCATIONS"),
    authority: z.literal("CODE_FACTS_AND_SOURCE_DECLARATIONS_NOT_BUSINESS_AUTHORITY"),
    testing: z.literal("TEST_ASSOCIATION_IS_NOT_BEHAVIOR_VERIFICATION"),
    object: MapObjectSchema,
    query: z.object({ within: z.string(), kinds: z.array(MapReferenceKindSchema) }).strict(),
    references: z.array(
      MapReferenceSchema.extend({
        contextRef: z.string(),
        owner: MapObjectSchema.optional(),
      }),
    ),
    gaps: z.array(MapGapSchema),
    nextCursor: z.string().optional(),
    pageExhausted: z.boolean(),
    coverage: z
      .object({
        precedingContexts: z.number().int().nonnegative(),
        totalContexts: z.number().int().nonnegative(),
        contextComplete: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type MapReferenceResult = z.infer<typeof MapReferenceResultSchema>;
