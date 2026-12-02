import { Context, Effect, Layer, Result } from "effect";
import type { Document } from "./Ast.js";
import { LoadError, type ParseError } from "./Diagnostic.js";
import type { Registry } from "./Filter.js";
import { type ParseOptions, parse } from "./Parser.js";
import type { Source } from "./Source.js";

export interface Loader {
  readonly load: (
    name: string,
    referrer: string,
    kind: "render" | "include" | "layout",
  ) => Effect.Effect<Source, LoadError>;
}

export class TemplateLoader extends Context.Service<TemplateLoader, Loader>()(
  "effect-liquid/TemplateLoader",
) {}

export type MemoryTemplate =
  | string
  | {
      readonly text: string;
      readonly revision?: string;
    };

export const memory = (templates: Readonly<Record<string, MemoryTemplate>> = {}) =>
  Layer.succeed(TemplateLoader, {
    load: (name) => {
      const entry = Object.getOwnPropertyDescriptor(templates, name)?.value as
        | MemoryTemplate
        | undefined;
      if (entry === undefined)
        return Effect.fail(new LoadError({ name, message: `Template not found: ${name}` }));
      if (typeof entry === "string") return Effect.succeed({ id: name, text: entry });
      return Effect.succeed({
        id: name,
        text: entry.text,
        ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
      });
    },
  });

export interface DependencyRevision {
  readonly specifier: string;
  readonly referrer: string;
  readonly kind: "render" | "include" | "layout";
  readonly id: string;
  readonly revision: string;
}

export interface TemplateCacheOptions {
  readonly maxEntries?: number;
  readonly maxSummaries?: number;
}

export interface TemplateCacheStats {
  readonly parseHits: number;
  readonly parseMisses: number;
  readonly parseEvictions: number;
  readonly parseSize: number;
  readonly summaryHits: number;
  readonly summaryMisses: number;
  readonly summaryEvictions: number;
  readonly summaryInvalidations: number;
  readonly summarySize: number;
}

export interface TemplateCache {
  readonly maxEntries: number;
  readonly maxSummaries: number;
  readonly getOrParse: <E = never, R = never>(
    source: Source,
    options?: ParseOptions,
    registry?: Registry<E, R>,
  ) => Effect.Effect<Document, ParseError>;
  readonly getSummary: <T>(key: string, loader: Loader) => Effect.Effect<T | undefined>;
  readonly setSummary: <T>(
    key: string,
    value: T,
    entryId: string,
    entryRevision: string,
    dependencies: readonly DependencyRevision[],
  ) => void;
  readonly invalidate: (templateId: string) => void;
  readonly clear: () => void;
  readonly stats: () => TemplateCacheStats;
}

export class TemplateCacheService extends Context.Service<TemplateCacheService, TemplateCache>()(
  "effect-liquid/TemplateCache",
) {}

export const cacheLayer = (options: TemplateCacheOptions = {}): Layer.Layer<TemplateCacheService> =>
  Layer.sync(TemplateCacheService, () => makeCache(options));

const registryIds = new WeakMap<object, number>();
let nextRegistryId = 1;

export const sourceRevision = (source: Source): string => source.revision ?? source.text;

export const registryRevision = <E, R>(registry: Registry<E, R>): string => {
  let id = registryIds.get(registry);
  if (id === undefined) {
    id = nextRegistryId++;
    registryIds.set(registry, id);
  }
  return `reg:${id}:${registry.filters.size}`;
};

export const parseOptionsKey = (options?: ParseOptions): string => {
  if (!options) return "";
  const entries = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      if (key === "tags" && value && typeof value === "object" && "tags" in value) {
        const tagMap = (value as { readonly tags: ReadonlyMap<string, { readonly kind: string }> })
          .tags;
        const tagEntries = [...tagMap.entries()]
          .map(([name, tag]) => [name, tag.kind] as const)
          .sort(([a], [b]) => a.localeCompare(b));
        return [key, tagEntries] as const;
      }
      return [key, value] as const;
    });
  return JSON.stringify(entries);
};

interface ParsedEntry {
  readonly sourceId: string;
  readonly revision: string;
  readonly document: Document;
}

interface SummaryEntry {
  readonly entryId: string;
  readonly entryRevision: string;
  readonly dependencies: readonly DependencyRevision[];
  readonly value: unknown;
}

const positiveInt = (value: number | undefined, fallback: number, name: string): number => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`${name} must be a positive integer`);
  return value;
};

export const makeCache = (options: TemplateCacheOptions = {}): TemplateCache => {
  const maxEntries = positiveInt(options.maxEntries, 256, "maxEntries");
  const maxSummaries = positiveInt(options.maxSummaries, maxEntries, "maxSummaries");
  const parsed = new Map<string, ParsedEntry>();
  const summaries = new Map<string, SummaryEntry>();
  let parseHits = 0;
  let parseMisses = 0;
  let parseEvictions = 0;
  let summaryHits = 0;
  let summaryMisses = 0;
  let summaryEvictions = 0;
  let summaryInvalidations = 0;

  const invalidateSummariesFor = (templateId: string, keepRevision?: string): void => {
    for (const [key, entry] of summaries) {
      const entryStale =
        entry.entryId === templateId &&
        (keepRevision === undefined || entry.entryRevision !== keepRevision);
      const depStale = entry.dependencies.some(
        (dep) =>
          dep.id === templateId && (keepRevision === undefined || dep.revision !== keepRevision),
      );
      if (entryStale || depStale) {
        summaries.delete(key);
        summaryInvalidations++;
      }
    }
  };

  return {
    maxEntries,
    maxSummaries,
    getOrParse: <E = never, R = never>(
      source: Source,
      parseOptions?: ParseOptions,
      registry?: Registry<E, R>,
    ): Effect.Effect<Document, ParseError> => {
      const rev = sourceRevision(source);
      const key = JSON.stringify([
        source.id,
        rev,
        parseOptionsKey(parseOptions),
        registry ? registryRevision(registry) : "",
      ]);
      const existing = parsed.get(key);
      if (existing) {
        parsed.delete(key);
        parsed.set(key, existing);
        parseHits++;
        return Effect.succeed(existing.document);
      }
      parseMisses++;
      return parse(source, parseOptions).pipe(
        Effect.tap((document) =>
          Effect.sync(() => {
            invalidateSummariesFor(source.id, rev);
            if (parsed.size >= maxEntries) {
              const oldest = parsed.keys().next().value;
              if (oldest !== undefined) {
                parsed.delete(oldest);
                parseEvictions++;
              }
            }
            parsed.set(key, { sourceId: source.id, revision: rev, document });
          }),
        ),
      );
    },
    getSummary: <T>(key: string, loader: Loader): Effect.Effect<T | undefined> =>
      Effect.gen(function* () {
        const entry = summaries.get(key);
        if (!entry) {
          summaryMisses++;
          return undefined;
        }
        for (const dep of entry.dependencies) {
          const loaded = yield* Effect.result(loader.load(dep.specifier, dep.referrer, dep.kind));
          if (
            Result.isFailure(loaded) ||
            loaded.success.id !== dep.id ||
            sourceRevision(loaded.success) !== dep.revision
          ) {
            summaries.delete(key);
            summaryInvalidations++;
            summaryMisses++;
            return undefined;
          }
        }
        summaries.delete(key);
        summaries.set(key, entry);
        summaryHits++;
        return entry.value as T;
      }),
    setSummary: <T>(
      key: string,
      value: T,
      entryId: string,
      entryRevision: string,
      dependencies: readonly DependencyRevision[],
    ): void => {
      if (summaries.has(key)) {
        summaries.delete(key);
      } else if (summaries.size >= maxSummaries) {
        const oldest = summaries.keys().next().value;
        if (oldest !== undefined) {
          summaries.delete(oldest);
          summaryEvictions++;
        }
      }
      summaries.set(key, { entryId, entryRevision, dependencies, value });
    },
    invalidate: (templateId: string): void => {
      for (const [key, entry] of parsed) {
        if (entry.sourceId === templateId) parsed.delete(key);
      }
      invalidateSummariesFor(templateId);
    },
    clear: (): void => {
      parsed.clear();
      summaries.clear();
    },
    stats: (): TemplateCacheStats => ({
      parseHits,
      parseMisses,
      parseEvictions,
      parseSize: parsed.size,
      summaryHits,
      summaryMisses,
      summaryEvictions,
      summaryInvalidations,
      summarySize: summaries.size,
    }),
  };
};
