import { type Effect, Function as Fn, Layer, type Stream } from "effect";
import { type Analysis, analyze as analyzeDocument } from "./Analyze.js";
import type { Document } from "./Ast.js";
import { type CheckOptions, type CheckResult, check as checkDocument } from "./Check.js";
import type {
  BuiltinFilterError,
  FilterFailure,
  LoadError,
  ParseError,
  RenderError,
  TagFailure,
} from "./Diagnostic.js";
import type { Registry } from "./Filter.js";
import {
  type RenderConfig,
  render as renderDocument,
  layer as renderLayer,
  renderStream as renderStreamDocument,
} from "./Render.js";
import type { AnyTagRegistry, TagRegistry } from "./Tag.js";
import { memory, type TemplateLoader } from "./TemplateLoader.js";
import type { Type } from "./Type.js";

type Failure<EF, ET = never> =
  | RenderError
  | ParseError
  | LoadError
  | FilterFailure<EF | BuiltinFilterError>
  | TagFailure<ET>;

const isDocument = (value: unknown): value is Document =>
  typeof value === "object" &&
  value !== null &&
  (value as { readonly _tag?: unknown })._tag === "Document" &&
  Array.isArray((value as { readonly body?: unknown }).body) &&
  typeof (value as { readonly source?: { readonly text?: unknown } }).source?.text === "string";

export const analyze: {
  <E = never, R = never>(
    registry?: Registry<E | BuiltinFilterError, R>,
    tags?: AnyTagRegistry,
  ): (document: Document) => Effect.Effect<Analysis>;
  <E = never, R = never>(
    document: Document,
    registry?: Registry<E | BuiltinFilterError, R>,
    tags?: AnyTagRegistry,
  ): Effect.Effect<Analysis>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isDocument(args[0]),
  <E = never, R = never>(
    document: Document,
    registry?: Registry<E | BuiltinFilterError, R>,
    tags?: AnyTagRegistry,
  ): Effect.Effect<Analysis> => analyzeDocument(document, registry, tags),
);

export const check: {
  <E = never, R = never>(
    contract: Type,
    options?: CheckOptions,
    registry?: Registry<E | BuiltinFilterError, R>,
    tags?: AnyTagRegistry,
  ): (document: Document) => Effect.Effect<CheckResult>;
  <E = never, R = never>(
    document: Document,
    contract: Type,
    options?: CheckOptions,
    registry?: Registry<E | BuiltinFilterError, R>,
    tags?: AnyTagRegistry,
  ): Effect.Effect<CheckResult>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isDocument(args[0]),
  <E = never, R = never>(
    document: Document,
    contract: Type,
    options?: CheckOptions,
    registry?: Registry<E | BuiltinFilterError, R>,
    tags?: AnyTagRegistry,
  ): Effect.Effect<CheckResult> => checkDocument(document, contract, options, registry, tags),
);

export const renderStream: {
  (
    document: Document,
    context?: unknown,
  ): Stream.Stream<string, Failure<never>, RenderConfig | TemplateLoader>;
  <EF, RF>(
    document: Document,
    context: unknown,
    registry: Registry<EF, RF>,
  ): Stream.Stream<string, Failure<EF>, RF | RenderConfig | TemplateLoader>;
  <ET, RT>(
    document: Document,
    context: unknown,
    registry: undefined,
    tags: TagRegistry<ET, RT>,
  ): Stream.Stream<string, Failure<never, ET>, RT | RenderConfig | TemplateLoader>;
  <EF, RF, ET, RT>(
    document: Document,
    context: unknown,
    registry: Registry<EF, RF>,
    tags: TagRegistry<ET, RT>,
  ): Stream.Stream<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader>;
  (
    context?: unknown,
  ): (document: Document) => Stream.Stream<string, Failure<never>, RenderConfig | TemplateLoader>;
  <EF, RF>(
    context: unknown,
    registry: Registry<EF, RF>,
  ): (document: Document) => Stream.Stream<string, Failure<EF>, RF | RenderConfig | TemplateLoader>;
  <ET, RT>(
    context: unknown,
    registry: undefined,
    tags: TagRegistry<ET, RT>,
  ): (
    document: Document,
  ) => Stream.Stream<string, Failure<never, ET>, RT | RenderConfig | TemplateLoader>;
  <EF, RF, ET, RT>(
    context: unknown,
    registry: Registry<EF, RF>,
    tags: TagRegistry<ET, RT>,
  ): (
    document: Document,
  ) => Stream.Stream<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isDocument(args[0]),
  <EF = never, RF = never, ET = never, RT = never>(
    document: Document,
    context?: unknown,
    registry?: Registry<EF, RF>,
    tags?: TagRegistry<ET, RT>,
  ): Stream.Stream<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader> => {
    if (registry !== undefined && tags !== undefined) {
      return renderStreamDocument(document, context, registry, tags);
    }
    if (registry !== undefined) {
      return renderStreamDocument(document, context, registry) as Stream.Stream<
        string,
        Failure<EF, ET>,
        RF | RT | RenderConfig | TemplateLoader
      >;
    }
    if (tags !== undefined) {
      return renderStreamDocument(document, context, undefined, tags) as Stream.Stream<
        string,
        Failure<EF, ET>,
        RF | RT | RenderConfig | TemplateLoader
      >;
    }
    return renderStreamDocument(document, context) as Stream.Stream<
      string,
      Failure<EF, ET>,
      RF | RT | RenderConfig | TemplateLoader
    >;
  },
);

export const render: {
  (
    document: Document,
    context?: unknown,
  ): Effect.Effect<string, Failure<never>, RenderConfig | TemplateLoader>;
  <EF, RF>(
    document: Document,
    context: unknown,
    registry: Registry<EF, RF>,
  ): Effect.Effect<string, Failure<EF>, RF | RenderConfig | TemplateLoader>;
  <ET, RT>(
    document: Document,
    context: unknown,
    registry: undefined,
    tags: TagRegistry<ET, RT>,
  ): Effect.Effect<string, Failure<never, ET>, RT | RenderConfig | TemplateLoader>;
  <EF, RF, ET, RT>(
    document: Document,
    context: unknown,
    registry: Registry<EF, RF>,
    tags: TagRegistry<ET, RT>,
  ): Effect.Effect<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader>;
  (
    context?: unknown,
  ): (document: Document) => Effect.Effect<string, Failure<never>, RenderConfig | TemplateLoader>;
  <EF, RF>(
    context: unknown,
    registry: Registry<EF, RF>,
  ): (document: Document) => Effect.Effect<string, Failure<EF>, RF | RenderConfig | TemplateLoader>;
  <ET, RT>(
    context: unknown,
    registry: undefined,
    tags: TagRegistry<ET, RT>,
  ): (
    document: Document,
  ) => Effect.Effect<string, Failure<never, ET>, RT | RenderConfig | TemplateLoader>;
  <EF, RF, ET, RT>(
    context: unknown,
    registry: Registry<EF, RF>,
    tags: TagRegistry<ET, RT>,
  ): (
    document: Document,
  ) => Effect.Effect<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isDocument(args[0]),
  <EF = never, RF = never, ET = never, RT = never>(
    document: Document,
    context?: unknown,
    registry?: Registry<EF, RF>,
    tags?: TagRegistry<ET, RT>,
  ): Effect.Effect<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader> => {
    if (registry !== undefined && tags !== undefined) {
      return renderDocument(document, context, registry, tags);
    }
    if (registry !== undefined) {
      return renderDocument(document, context, registry) as Effect.Effect<
        string,
        Failure<EF, ET>,
        RF | RT | RenderConfig | TemplateLoader
      >;
    }
    if (tags !== undefined) {
      return renderDocument(document, context, undefined, tags) as Effect.Effect<
        string,
        Failure<EF, ET>,
        RF | RT | RenderConfig | TemplateLoader
      >;
    }
    return renderDocument(document, context) as Effect.Effect<
      string,
      Failure<EF, ET>,
      RF | RT | RenderConfig | TemplateLoader
    >;
  },
);

export { checkProject } from "./CheckProject.js";
export { parse } from "./Parser.js";
export { analyzeProject } from "./Project.js";
export {
  type ReadableStreamOptions,
  toByteReadableStream,
  toByteReadableStreamEffect,
  toReadableStream,
  toReadableStreamEffect,
} from "./StreamAdapter.js";
export * as Tag from "./Tag.js";
export {
  cacheLayer,
  makeCache,
  type TemplateCache,
  type TemplateCacheOptions,
  TemplateCacheService,
  type TemplateCacheStats,
} from "./TemplateLoader.js";
export { liquid } from "./TypedLiquid.js";
export const layer = /*#__PURE__*/ Layer.merge(/*#__PURE__*/ renderLayer(), /*#__PURE__*/ memory());
