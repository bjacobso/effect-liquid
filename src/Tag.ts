import { type Effect, Function as Fn, Pipeable } from "effect";
import type { CustomTagNode, Expression, Node } from "./Ast.js";
import {
  type Diagnostic,
  type FilterFailure,
  type LoadError,
  ParseError,
  type RenderError,
  TagFailure,
} from "./Diagnostic.js";
import { Expressions } from "./ExpressionParser.js";
import type { Config } from "./Render.js";
import type { Span } from "./Source.js";
import type * as T from "./Type.js";
import type { Value } from "./Value.js";

export { TagFailure };

export type TagEvalError = ParseError | RenderError | FilterFailure<unknown>;

export type TagRuntimeError = TagEvalError | LoadError | TagFailure<unknown>;

export type CustomTagKind = "inline" | "block";

export type BindingKind = "assign" | "capture" | "loop" | "builtin" | "counter";

export interface CustomTagMetadata {
  readonly scope: "none" | "template" | "local";
  readonly controlFlow?: "sequential" | "branch" | "loop";
  readonly bindings?: readonly BindingKind[];
  readonly restoresShadowedLocals?: boolean;
  readonly readsBeforeWrite?: boolean;
  readonly writesAfterBody?: boolean;
}

export interface ParsedTagArgs {
  readonly positional: readonly Expression[];
  readonly named: Readonly<Record<string, Expression>>;
}

export interface BaseTagContext {
  readonly name: string;
  readonly rawArgs: string;
  readonly args: readonly Value[];
  readonly named: Readonly<Record<string, Value>>;
  readonly span: Span;
  readonly argsSpan: Span;
  readonly scope: Readonly<Record<string, Value>>;
  readonly get: (name: string) => Value | undefined;
  readonly set: (name: string, value: Value) => void;
  readonly evaluate: (
    expression: string | Expression,
  ) => Effect.Effect<Value | undefined, TagEvalError>;
  readonly config: Config;
}

export interface InlineTagContext extends BaseTagContext {
  readonly kind: "inline";
}

export interface BlockTagContext extends BaseTagContext {
  readonly kind: "block";
  readonly body: readonly Node[];
  readonly renderBody: (
    locals?: Readonly<Record<string, Value>>,
  ) => Effect.Effect<string, TagRuntimeError>;
}

export type TagContext = InlineTagContext | BlockTagContext;

export interface AnalyzeContext {
  readonly node: CustomTagNode;
  readonly args: readonly Expression[];
  readonly named: Readonly<Record<string, Expression>>;
  readonly read: (expression: string | Expression) => void;
  readonly write: (name: string, kind?: BindingKind, origins?: readonly string[]) => void;
  readonly writeLocal: (name: string, kind?: BindingKind, origins?: readonly string[]) => void;
  readonly analyzeBody: (locals?: Readonly<Record<string, readonly string[]>>) => void;
  readonly reportDiagnostic: (diagnostic: Diagnostic) => void;
  readonly addCoverageReason: (reason: string) => void;
}

export interface CheckContext {
  readonly node: CustomTagNode;
  readonly args: readonly Expression[];
  readonly named: Readonly<Record<string, Expression>>;
  readonly mode: "strict" | "compatibility";
  readonly infer: (expression: string | Expression, guard?: boolean) => T.Type;
  readonly lookup: (name: string) => T.Type;
  readonly set: (name: string, type: T.Type) => void;
  readonly checkBody: (locals?: Readonly<Record<string, T.Type>>) => void;
  readonly report: (
    code: string,
    message: string,
    span?: Span,
    severity?: "error" | "warning",
  ) => void;
  readonly markUnknown: (reason: string, span?: Span) => void;
}

// biome-ignore lint/suspicious/noConfusingVoidType: allows both Effect.void and string outputs
export type TagOutput = string | void;

export interface InlineTag<E = never, R = never> {
  readonly kind: "inline";
  readonly rawArgsOnly?: boolean;
  readonly run: (ctx: InlineTagContext) => Effect.Effect<TagOutput, E | TagEvalError, R>;
  readonly metadata?: CustomTagMetadata;
  readonly analyze?: (ctx: AnalyzeContext) => void;
  readonly check?: (ctx: CheckContext) => void;
}

export interface BlockTag<E = never, R = never> {
  readonly kind: "block";
  readonly rawArgsOnly?: boolean;
  readonly run: (ctx: BlockTagContext) => Effect.Effect<TagOutput, E | TagRuntimeError, R>;
  readonly metadata?: CustomTagMetadata;
  readonly analyze?: (ctx: AnalyzeContext) => void;
  readonly check?: (ctx: CheckContext) => void;
}

export type Tag<E = never, R = never> = InlineTag<E, R> | BlockTag<E, R>;

export interface TagRegistry<E = never, R = never> extends Pipeable.Pipeable {
  readonly tags: ReadonlyMap<string, Tag<E, R>>;
}

export type Registry<E = never, R = never> = TagRegistry<E, R>;

export type AnyTagRegistry = TagRegistry<unknown, unknown>;

const TagRegistryProto = {
  pipe() {
    // biome-ignore lint/complexity/noArguments: Pipeable.pipeArguments requires arguments
    return Pipeable.pipeArguments(this, arguments);
  },
};

function makeRegistry<E = never, R = never>(
  tags: ReadonlyMap<string, Tag<E, R>>,
): TagRegistry<E, R> {
  const registry = Object.create(TagRegistryProto) as {
    tags: ReadonlyMap<string, Tag<E, R>>;
  } & Pipeable.Pipeable;
  registry.tags = tags;
  return registry;
}

export const empty: TagRegistry = /*#__PURE__*/ makeRegistry(new Map());

export function inline<E = never, R = never>(
  definition: Omit<InlineTag<E, R>, "kind">,
): InlineTag<E, R> {
  return { kind: "inline", ...definition };
}

export function block<E = never, R = never>(
  definition: Omit<BlockTag<E, R>, "kind">,
): BlockTag<E, R> {
  return { kind: "block", ...definition };
}

export const add: {
  <E2, R2>(
    name: string,
    tag: Tag<E2, R2>,
  ): <E, R>(registry: TagRegistry<E, R>) => TagRegistry<E | E2, R | R2>;
  <E, R, E2, R2>(
    registry: TagRegistry<E, R>,
    name: string,
    tag: Tag<E2, R2>,
  ): TagRegistry<E | E2, R | R2>;
} = /*#__PURE__*/ Fn.dual(
  3,
  <E, R, E2, R2>(
    registry: TagRegistry<E, R>,
    name: string,
    tag: Tag<E2, R2>,
  ): TagRegistry<E | E2, R | R2> => {
    const tags = new Map<string, Tag<E | E2, R | R2>>(registry.tags);
    tags.set(name, tag);
    return makeRegistry(tags);
  },
);

export const merge: {
  <E2, R2>(
    right: TagRegistry<E2, R2>,
  ): <E, R>(left: TagRegistry<E, R>) => TagRegistry<E | E2, R | R2>;
  <E, R, E2, R2>(left: TagRegistry<E, R>, right: TagRegistry<E2, R2>): TagRegistry<E | E2, R | R2>;
} = /*#__PURE__*/ Fn.dual(
  2,
  <E, R, E2, R2>(
    left: TagRegistry<E, R>,
    right: TagRegistry<E2, R2>,
  ): TagRegistry<E | E2, R | R2> => {
    const tags = new Map<string, Tag<E | E2, R | R2>>(left.tags);
    for (const [name, tag] of right.tags) {
      tags.set(name, tag);
    }
    return makeRegistry(tags);
  },
);

export const lookup: {
  (name: string): <E, R>(registry: TagRegistry<E, R>) => Tag<E, R> | undefined;
  <E, R>(registry: TagRegistry<E, R>, name: string): Tag<E, R> | undefined;
} = /*#__PURE__*/ Fn.dual(
  2,
  <E, R>(registry: TagRegistry<E, R>, name: string): Tag<E, R> | undefined =>
    registry.tags.get(name),
);

/**
 * Parse standard Liquid tag arguments (positional expressions and `key: value` named pairs).
 * Returns `undefined` when the raw argument text uses custom non-Liquid syntax.
 */
export function parseTagArgs(
  rawArgs: string,
  argsSpan: Span,
  groupedExpressions = false,
): ParsedTagArgs | undefined {
  if (!rawArgs.trim()) {
    return { positional: [], named: Object.create(null) };
  }
  try {
    const parser = new Expressions(
      { kind: "tag", text: rawArgs, offset: argsSpan.start, span: argsSpan },
      128,
      groupedExpressions,
    );
    const positional: Expression[] = [];
    const named: Record<string, Expression> = Object.create(null);
    while (parser.pos < parser.words.length) {
      if (parser.words[parser.pos + 1]?.text === ":" && !parser.words[parser.pos]?.quoted) {
        const key = parser.name();
        parser.need(":");
        if (Object.hasOwn(named, key)) parser.fail(`Duplicate tag argument: ${key}`);
        named[key] = parser.pipeline();
      } else {
        positional.push(parser.pipeline());
      }
      parser.take(",");
    }
    parser.done();
    return { positional, named };
  } catch (error) {
    if (error instanceof ParseError) return undefined;
    throw error;
  }
}
