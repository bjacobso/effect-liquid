import { Cause, Clock, Context, Effect, Layer, Option, Stream } from "effect";
import type { Document, Expression, Node } from "./Ast.js";
import { registry as builtins } from "./Builtins.js";
import { DEFAULT_DATE_FORMAT } from "./DateFilters.js";
import {
  BuiltinFilterError,
  FilterFailure,
  LoadError,
  ParseError,
  RenderError,
  TagFailure,
} from "./Diagnostic.js";
import { embeddedExpression } from "./EmbeddedExpression.js";
import type { DateOptions, FilterCallContext, Registry } from "./Filter.js";
import type { DelimiterOptions, WhitespaceOptions } from "./Lexer.js";
import { parse } from "./Parser.js";
import type { Source, Span } from "./Source.js";
import {
  empty as emptyTags,
  parseTagArgs,
  type TagEvalError,
  type TagRegistry,
  type TagRuntimeError,
} from "./Tag.js";
import { type TemplateCache, TemplateCacheService, TemplateLoader } from "./TemplateLoader.js";
import {
  blank,
  empty,
  isArray,
  isDate,
  lookup,
  normalize,
  stringify,
  truthy,
  type Value,
} from "./Value.js";

export interface Config extends DateOptions {
  readonly memoryLimit?: number | undefined;
  readonly renderLimit?: number | undefined;
  readonly strictVariables: boolean;
  readonly strictFilters: boolean;
  readonly dynamicPartials: boolean;
  readonly jekyllWhere: boolean;
  readonly jsTruthy: boolean;
  readonly lenientIf: boolean;
  readonly orderedFilterParameters: boolean;
  readonly outputEscape: "escape" | "json" | undefined;
  readonly dateFormat: string;
  readonly locale: string | undefined;
  readonly preserveTimezones: boolean;
  readonly timezoneOffset: number | string | undefined;
  readonly maxSteps: number;
  readonly maxIterations: number;
  readonly maxOutputBytes: number;
  readonly maxCaptureBytes: number | undefined;
  readonly maxDepth: number;
  readonly maxRenderMs: number | undefined;
  readonly maxMemory: number | undefined;
  readonly globals: Readonly<Record<string, Value>>;
}

export const defaults: Config = {
  strictVariables: false,
  strictFilters: true,
  dynamicPartials: true,
  jekyllWhere: false,
  jsTruthy: false,
  lenientIf: false,
  orderedFilterParameters: false,
  outputEscape: undefined,
  timezoneOffset: undefined,
  preserveTimezones: false,
  locale: "en-US",
  dateFormat: DEFAULT_DATE_FORMAT,
  memoryLimit: undefined,
  renderLimit: undefined,
  maxSteps: 1_000_000,
  maxIterations: 100_000,
  maxOutputBytes: 10_000_000,
  maxCaptureBytes: undefined,
  maxDepth: 64,
  maxRenderMs: undefined,
  maxMemory: undefined,
  globals: {},
};

export class RenderConfig extends Context.Service<RenderConfig, Config>()(
  "effect-liquid/RenderConfig",
) {}

export const layer = (config: Partial<Config> = {}) =>
  Layer.succeed(RenderConfig, { ...defaults, ...config });

interface State {
  whitespace: WhitespaceOptions & { readonly parseLimit?: number };
  delimiters: DelimiterOptions;
  groupedExpressions: boolean;
  scopes: Record<string, Value>[];
  cycles: Map<string, number>;
  continuations: Map<string, number>;
  steps: number;
  iterations: number;
  outputBytes: number;
  bufferedBytes: number;
  bufferingDepth: number;
  memoryAlloc: number;
  allocationUnits: number;
  clock: Clock.Clock;
  deadline: number | undefined;
  cache: TemplateCache | undefined;
  control: "break" | "continue" | undefined;
  depth: number;
  filterDepth: number;
  lenientDepth: number;
  layoutStore: boolean;
  layoutBlocks: Map<string, readonly Node[]>;
  config: Config;
}

type Failure<EF, ET = never> =
  | RenderError
  | ParseError
  | LoadError
  | FilterFailure<EF | BuiltinFilterError>
  | TagFailure<ET>;

// The interpreter yields only at Effect boundaries. Ordinary AST evaluation stays on
// the current stack; both render drivers share these instructions and accounting.
type Evaluation<A, EF, RF, ET = never> = Generator<
  Effect.Effect<unknown, Failure<EF, ET>, RF>,
  A,
  unknown
>;
type Rendering<EF, RF, ET = never, RT = never> = Generator<
  string | Effect.Effect<unknown, Failure<EF, ET>, RF | RT | TemplateLoader>,
  void,
  unknown
>;

function* perform<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Generator<Effect.Effect<unknown, E, R>, A, unknown> {
  return (yield effect) as A;
}

function isTagRuntimeError(error: unknown): error is TagRuntimeError {
  return (
    error instanceof RenderError ||
    error instanceof ParseError ||
    error instanceof LoadError ||
    error instanceof FilterFailure ||
    error instanceof TagFailure
  );
}

function parseLoadedSource<EF, RF, ET, RT>(
  source: Source,
  state: State,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
): Effect.Effect<Document, ParseError> {
  const parseOptions = {
    ...state.whitespace,
    ...state.delimiters,
    groupedExpressions: state.groupedExpressions,
    tags,
  };
  return state.cache
    ? state.cache.getOrParse(source, parseOptions, registry)
    : parse(source, parseOptions);
}

function snapshotScope(state: State): Record<string, Value> {
  const out: Record<string, Value> = Object.create(null);
  for (const frame of state.scopes) {
    for (const key of Object.keys(frame)) {
      out[key] = frame[key]!;
    }
  }
  return out;
}

function* tick(state: State, at: Span): Evaluation<void, never, never> {
  if (++state.steps > state.config.maxSteps)
    yield* perform(
      Effect.fail(
        new RenderError({
          code: "ResourceLimitExceeded",
          message: "Work limit exceeded",
          span: at,
        }),
      ),
    );
  if (state.deadline !== undefined && state.clock.currentTimeMillisUnsafe() > state.deadline)
    yield* perform(
      Effect.fail(
        new RenderError({
          code: "ResourceLimitExceeded",
          message: "Render time limit exceeded",
          span: at,
        }),
      ),
    );
  if (state.steps % 256 === 0) yield* perform(Effect.yieldNow);
}

function* allocate(state: State, units: number, at: Span): Evaluation<void, never, never> {
  const budget = Math.min(
    defaults.maxOutputBytes,
    state.config.memoryLimit ?? defaults.maxOutputBytes,
  );
  if (!Number.isFinite(units) || units < 0 || units > budget - state.allocationUnits)
    yield* perform(
      Effect.fail(
        new RenderError({
          code: "ResourceLimitExceeded",
          message: "Memory allocation limit exceeded",
          span: at,
        }),
      ),
    );
  state.allocationUnits += units;
}

function* alloc(state: State, count: number, at: Span): Evaluation<void, never, never> {
  if (state.config.maxMemory === undefined || count <= 0) return;
  state.memoryAlloc += count;
  if (state.memoryAlloc > state.config.maxMemory)
    yield* perform(
      Effect.fail(
        new RenderError({
          code: "ResourceLimitExceeded",
          message: "Memory limit exceeded",
          span: at,
        }),
      ),
    );
}

function get(state: State, name: string): Value | undefined {
  for (let i = state.scopes.length - 1; i >= 0; i--) {
    const value = Object.getOwnPropertyDescriptor(state.scopes[i]!, name)?.value as
      | Value
      | undefined;
    if (value !== undefined) return value;
  }
  return undefined;
}

function isOrderedComparable(value: Value | undefined): value is boolean | number | string | Date {
  return value != null && (typeof value !== "object" || isDate(value));
}

function enumerable(value: Value | undefined): readonly Value[] {
  if (isArray(value)) return value;
  if (typeof value === "string") return value ? [value] : [];
  if (value && typeof value === "object")
    return Object.entries(value).map(([key, item]) => [key, item]);
  return [];
}

function loopInfo(index: number, length: number, name?: string): Record<string, Value> {
  return {
    ...(name === undefined ? {} : { name }),
    index: index + 1,
    index0: index,
    rindex: length - index,
    rindex0: length - index - 1,
    first: index === 0,
    last: index === length - 1,
    length,
  };
}

function isTruthy(state: State, value: Value | undefined): boolean {
  return state.config.jsTruthy ? Boolean(value) : truthy(value);
}

function equal(a: Value | undefined, b: Value | undefined): boolean {
  if (a == null && b == null) return true;
  if (isArray(a) && isArray(b)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  return a === b;
}

function* evaluateLenient<E, R>(
  expression: Expression,
  state: State,
  registry: Registry<E, R>,
): Evaluation<Value | undefined, E, R> {
  state.lenientDepth++;
  try {
    return yield* evaluate(expression, state, registry);
  } finally {
    state.lenientDepth--;
  }
}

function* evaluate<E, R>(
  expression: Expression,
  state: State,
  registry: Registry<E, R>,
): Evaluation<Value | undefined, E, R> {
  yield* tick(state, expression.span);
  switch (expression._tag) {
    case "Literal":
      return expression.value;
    case "Special":
      return null;
    case "Access": {
      let value = yield* evaluate(expression.receiver, state, registry);
      for (const segment of expression.segments)
        value = lookup(value, yield* evaluate(segment, state, registry));
      return value;
    }
    case "Lookup": {
      let value = get(state, expression.root);
      for (const segment of expression.segments)
        value = lookup(value, yield* evaluate(segment, state, registry));
      if (value === undefined && state.config.strictVariables && state.lenientDepth === 0)
        return yield* perform(
          Effect.fail(
            new RenderError({
              code: "MissingVariable",
              message: `Missing variable: ${expression.root}`,
              span: expression.span,
            }),
          ),
        );
      return value;
    }
    case "SelfLookup": {
      const [first, ...rest] = expression.segments;
      let value = get(state, stringify(yield* evaluate(first!, state, registry)));
      for (const segment of rest) value = lookup(value, yield* evaluate(segment, state, registry));
      if (value === undefined && state.config.strictVariables && state.lenientDepth === 0)
        return yield* perform(
          Effect.fail(
            new RenderError({
              code: "MissingVariable",
              message: "Missing variable: context lookup",
              span: expression.span,
            }),
          ),
        );
      return value;
    }
    case "Not":
      return !isTruthy(state, yield* evaluate(expression.value, state, registry));
    case "Range": {
      const from = Number(yield* evaluate(expression.from, state, registry));
      const to = Number(yield* evaluate(expression.to, state, registry));
      if (Number.isNaN(from) || Number.isNaN(to)) return [];
      const length = Math.max(0, Math.ceil(to + 1 - from));
      if (!Number.isFinite(length) || length > state.config.maxIterations)
        return yield* perform(
          Effect.fail(
            new RenderError({
              code: "ResourceLimitExceeded",
              message: "Range limit exceeded",
              span: expression.span,
            }),
          ),
        );
      yield* allocate(state, length, expression.span);
      yield* alloc(state, length, expression.span);
      return Array.from({ length }, (_, i) => from + i);
    }
    case "Binary": {
      const left = yield* evaluate(expression.left, state, registry);
      if (expression.operator === "and")
        return (
          isTruthy(state, left) &&
          isTruthy(state, yield* evaluate(expression.right, state, registry))
        );
      if (expression.operator === "or")
        return (
          isTruthy(state, left) ||
          isTruthy(state, yield* evaluate(expression.right, state, registry))
        );
      const right = yield* evaluate(expression.right, state, registry);
      const eq =
        expression.left._tag === "Special" && expression.right._tag === "Special"
          ? false
          : expression.right._tag === "Special"
            ? expression.right.value === "empty"
              ? empty(left)
              : blank(left)
            : expression.left._tag === "Special"
              ? expression.left.value === "empty"
                ? empty(right)
                : blank(right)
              : equal(left, right);
      switch (expression.operator) {
        case "==":
          return eq;
        case "!=":
          return !eq;
        case "contains":
          return typeof left === "string"
            ? left.includes(stringify(right))
            : isArray(left) && left.some((x) => equal(x, right));
        case ">":
          return isOrderedComparable(left) && isOrderedComparable(right) && left > right;
        case "<":
          return isOrderedComparable(left) && isOrderedComparable(right) && left < right;
        case ">=":
          return isOrderedComparable(left) && isOrderedComparable(right) && left >= right;
        case "<=":
          return isOrderedComparable(left) && isOrderedComparable(right) && left <= right;
        default:
          return false;
      }
    }
    case "Filter": {
      const rawInput = yield* state.config.lenientIf && expression.name === "default"
        ? evaluateLenient(expression.input, state, registry)
        : evaluate(expression.input, state, registry);
      const input = rawInput ?? null;
      const args: Value[] = [];
      const missingArguments: boolean[] = [];
      const specialArguments: ("empty" | "blank" | undefined)[] = [];
      for (const arg of expression.args) {
        const value = yield* evaluate(arg, state, registry);
        args.push(value ?? null);
        missingArguments.push(value === undefined);
        specialArguments.push(arg._tag === "Special" ? arg.value : undefined);
      }
      const named: Record<string, Value> = Object.create(null);
      for (const [key, arg] of Object.entries(expression.named))
        named[key] = (yield* evaluate(arg, state, registry)) ?? null;
      const filter = registry.filters.get(expression.name);
      if (
        ["json", "jsonify", "inspect"].includes(expression.name) &&
        rawInput === undefined &&
        filter === builtins.filters.get(expression.name)
      )
        return undefined;
      if (!filter) {
        if (!state.config.strictFilters) return input;
        return yield* perform(
          Effect.fail(
            new RenderError({
              code: "UnknownFilter",
              message: `Unknown filter: ${expression.name}`,
              span: expression.span,
            }),
          ),
        );
      }
      if ("expression" in filter) {
        if (state.filterDepth >= state.config.maxDepth)
          return yield* perform(
            Effect.fail(
              new RenderError({
                code: "ResourceLimitExceeded",
                message: "Expression filter nesting limit exceeded",
                span: expression.span,
              }),
            ),
          );
        const predicateText = stringify(args[1]);
        state.steps += predicateText.length;
        yield* tick(state, expression.span);
        const predicate = yield* perform(
          Effect.try({
            try: () =>
              embeddedExpression(
                predicateText,
                expression.args[1]?.span ?? expression.span,
                state.groupedExpressions,
              ),
            catch: (cause) => {
              if (cause instanceof ParseError)
                return new FilterFailure({
                  name: expression.name,
                  cause: new BuiltinFilterError({ message: cause.message }),
                  span: expression.span,
                });
              throw cause;
            },
          }),
        );
        const alias = stringify(args[0]);
        const values =
          filter.expression === "group_by"
            ? enumerable(input)
            : input === null
              ? []
              : isArray(input)
                ? input
                : [input];
        const result: Value[] = [];
        const groups = new Map<Value | undefined, Value[]>();
        state.filterDepth++;
        try {
          for (let index = 0; index < values.length; index++) {
            if (++state.iterations > state.config.maxIterations)
              return yield* perform(
                Effect.fail(
                  new RenderError({
                    code: "ResourceLimitExceeded",
                    message: "Iteration limit exceeded",
                    span: expression.span,
                  }),
                ),
              );
            state.scopes.push({ [alias]: values[index]! });
            let selected: Value | undefined;
            try {
              selected = yield* evaluate(predicate, state, registry);
            } finally {
              state.scopes.pop();
            }
            if (filter.expression === "group_by") {
              const bucket = groups.get(selected);
              if (bucket) bucket.push(values[index]!);
              else groups.set(selected, [values[index]!]);
            } else if (filter.expression === "where" || filter.expression === "reject") {
              if (selected === (filter.expression === "where")) result.push(values[index]!);
            } else if (selected) {
              return filter.expression === "has"
                ? true
                : filter.expression === "find_index"
                  ? index
                  : values[index];
            }
          }
          if (filter.expression === "group_by")
            return [...groups].map(([name, items]) => ({
              ...(name !== undefined ? { name } : {}),
              items,
            }));
          if (filter.expression === "where" || filter.expression === "reject") return result;
          return filter.expression === "has" ? false : undefined;
        } finally {
          state.filterDepth--;
        }
      }
      let cachedScope: Record<string, Value> | undefined;
      const callContext: FilterCallContext = {
        missingArguments,
        nilArguments: expression.args.map((arg) => arg._tag === "Literal" && arg.value === null),
        specialArguments,
        jekyllWhere: state.config.jekyllWhere,
        jsTruthy: state.config.jsTruthy,
        date: state.config,
        allocationLimit:
          Math.min(defaults.maxOutputBytes, state.config.memoryLimit ?? defaults.maxOutputBytes) -
          state.allocationUnits,
        get: (name: string) => get(state, name),
        get scope(): Readonly<Record<string, Value>> {
          cachedScope ??= snapshotScope(state);
          return cachedScope;
        },
      };
      if (filter.allocation)
        yield* allocate(
          state,
          filter.allocation(input ?? null, args, callContext),
          expression.span,
        );
      const result = yield* perform(
        Effect.suspend(() =>
          filter
            .run(input, args, named, callContext)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new FilterFailure({ name: expression.name, cause, span: expression.span }),
              ),
            ),
        ),
      );
      if (result === undefined) return undefined;
      const normalized = yield* perform(normalize(result, expression.span));
      if (isArray(normalized)) yield* alloc(state, normalized.length, expression.span);
      else if (typeof normalized === "string")
        yield* alloc(state, normalized.length, expression.span);
      return normalized;
    }
  }
}

// Count UTF-8 bytes without allocating an encoded copy. TextEncoder replaces
// unpaired surrogates with U+FFFD (three bytes); valid pairs occupy four bytes.
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function* output(text: string, state: State, at: Span): Rendering<never, never> {
  if (state.bufferingDepth === 0) {
    state.outputBytes += utf8Length(text);
    if (state.outputBytes > state.config.maxOutputBytes)
      yield* perform(
        Effect.fail(
          new RenderError({
            code: "ResourceLimitExceeded",
            message: "Output limit exceeded",
            span: at,
          }),
        ),
      );
    yield* alloc(state, text.length, at);
  }
  yield text;
}

function* collectTopLevel<EF, RF, ET, RT>(
  iterator: Rendering<EF, RF, ET, RT>,
): Evaluation<string, EF, RF | RT | TemplateLoader, ET> {
  const chunks: string[] = [];
  let input: unknown;
  try {
    while (true) {
      const next = iterator.next(input);
      if (next.done) return chunks.join("");
      if (typeof next.value === "string") {
        chunks.push(next.value);
        input = undefined;
      } else input = yield* perform(next.value);
    }
  } finally {
    iterator.return();
  }
}

function* bufferBounded<EF, RF, ET, RT>(
  iterator: Rendering<EF, RF, ET, RT>,
  state: State,
  at: Span,
  kind: "capture" | "layout",
): Evaluation<string, EF, RF | RT | TemplateLoader, ET> {
  const maxBytes = state.config.maxCaptureBytes ?? state.config.maxOutputBytes;
  const chunks: string[] = [];
  let input: unknown;
  state.bufferingDepth++;
  try {
    while (true) {
      const next = iterator.next(input);
      if (next.done) return chunks.join("");
      if (typeof next.value === "string") {
        const chunkBytes = utf8Length(next.value);
        if (state.bufferedBytes + chunkBytes > maxBytes)
          yield* perform(
            Effect.fail(
              new RenderError({
                code: "ResourceLimitExceeded",
                message:
                  kind === "capture"
                    ? "Capture buffer limit exceeded"
                    : "Layout buffer limit exceeded",
                span: at,
              }),
            ),
          );
        state.bufferedBytes += chunkBytes;
        yield* alloc(state, next.value.length, at);
        chunks.push(next.value);
        input = undefined;
      } else input = yield* perform(next.value);
    }
  } finally {
    state.bufferingDepth--;
    iterator.return();
  }
}

function runEvaluation<A, EF, RF, ET>(
  iterator: Evaluation<A, EF, RF, ET>,
): Effect.Effect<A, Failure<EF, ET>, RF> {
  return Effect.gen(function* () {
    let input: unknown;
    while (true) {
      const next = iterator.next(input);
      if (next.done) return next.value;
      input = yield* next.value;
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        iterator.return(undefined as A);
      }),
    ),
  );
}

function* resolveTemplateName<EF, RF, ET, RT>(
  template: Expression,
  state: State,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
  at: Span,
): Evaluation<string, EF, RF | RT | TemplateLoader, ET> {
  if (!state.config.dynamicPartials) {
    if (template._tag === "Literal") return stringify(template.value);
    if (template._tag === "Lookup") {
      let staticName = template.root;
      for (const segment of template.segments) {
        if (segment._tag === "Literal" && typeof segment.value === "string")
          staticName += `.${segment.value}`;
      }
      return staticName;
    }
  }
  let name = stringify(yield* evaluate(template, state, registry));
  const outputLeft = state.delimiters.outputDelimiterLeft ?? "{{";
  const tagLeft = state.delimiters.tagDelimiterLeft ?? "{%";
  if (
    state.config.dynamicPartials &&
    template._tag === "Literal" &&
    typeof template.value === "string" &&
    (name.includes(outputLeft) || name.includes(tagLeft))
  ) {
    const nameDocument = yield* perform(
      parse(name, {
        ...state.whitespace,
        ...state.delimiters,
        groupedExpressions: state.groupedExpressions,
        tags,
      }),
    );
    name = yield* bufferBounded(
      nodes(nameDocument.body, state, registry, tags),
      state,
      at,
      "capture",
    );
  }
  return name;
}

function* nodes<EF, RF, ET, RT>(
  body: readonly Node[],
  state: State,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
  allowInterruptedFirst = false,
): Rendering<EF, RF, ET, RT> {
  for (let index = 0; index < body.length; index++) {
    if (state.control && !(allowInterruptedFirst && index === 0)) return;
    const node = body[index]!;
    yield* tick(state, node.span);
    const ev = (expression: Expression) => evaluate(expression, state, registry);
    const emit = (text: string) => output(text, state, node.span);
    switch (node._tag) {
      case "Text":
        yield* emit(node.value);
        break;
      case "Output": {
        const value = yield* ev(node.expression);
        if (
          !state.config.outputEscape ||
          (node.expression._tag === "Filter" && node.expression.name === "raw")
        ) {
          yield* emit(stringify(value));
          break;
        }
        const escaped =
          state.config.outputEscape === "json"
            ? (JSON.stringify(value) ?? "")
            : stringify(value).replace(
                /[&<>"']/g,
                (character) =>
                  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&#34;", "'": "&#39;" })[
                    character
                  ]!,
              );
        yield* emit(escaped);
        break;
      }
      case "Counter": {
        const environment = state.scopes[1]!;
        const previous = Object.getOwnPropertyDescriptor(environment, node.name)?.value;
        const current = typeof previous === "number" ? previous : 0;
        environment[node.name] = current + node.direction;
        yield* emit(String(node.direction === 1 ? current : current - 1));
        break;
      }
      case "Cycle": {
        const group = node.group ? yield* ev(node.group) : undefined;
        const key = JSON.stringify([String(group), node.key]);
        const index = state.cycles.get(key) ?? 0;
        state.cycles.set(key, (index + 1) % node.values.length);
        const value = yield* ev(node.values[index]!);
        yield* emit(value === false ? "" : stringify(value));
        break;
      }
      case "Assign":
        state.scopes[2]![node.name] = (yield* ev(node.expression)) ?? null;
        break;
      case "Capture":
        state.scopes[2]![node.name] = yield* bufferBounded(
          nodes(node.body, state, registry, tags),
          state,
          node.span,
          "capture",
        );
        break;
      case "Break":
        state.control = "break";
        break;
      case "Continue":
        state.control = "continue";
        break;
      case "If": {
        let selected = node.otherwise;
        for (const branch of node.branches) {
          if (
            isTruthy(
              state,
              yield* state.config.lenientIf
                ? evaluateLenient(branch.condition, state, registry)
                : ev(branch.condition),
            )
          ) {
            selected = branch.body;
            break;
          }
        }
        yield* nodes(selected, state, registry, tags);
        break;
      }
      case "Case": {
        const value = node.expression._tag === "Special" ? "" : yield* ev(node.expression);
        let branchHit = false;
        for (const branch of node.branches) {
          for (const test of branch.values) {
            const matched =
              test._tag === "Special"
                ? test.value === "blank"
                  ? blank(value)
                  : empty(value)
                : equal(value, yield* ev(test));
            if (matched) {
              branchHit = true;
              yield* nodes(branch.body, state, registry, tags);
              break;
            }
          }
        }
        if (!branchHit) yield* nodes(node.otherwise, state, registry, tags);
        break;
      }
      case "For":
      case "TableRow": {
        let values = enumerable(yield* ev(node.collection));
        if (node._tag === "For" && !values.length) {
          yield* nodes(node.otherwise, state, registry, tags);
          break;
        }
        const rawOffset =
          node._tag === "For" && node.offsetContinue
            ? (state.continuations.get(node.key) ?? 0)
            : node.offset
              ? yield* ev(node.offset)
              : 0;
        const offset = rawOffset === undefined ? 0 : Number(rawOffset);
        const rawLimit = node.limit ? yield* ev(node.limit) : undefined;
        const limit = rawLimit === undefined ? values.length : Number(rawLimit);
        if (node._tag === "For" && state.config.orderedFilterParameters && node.modifierOrder) {
          for (const mod of node.modifierOrder) {
            if (mod === "offset") values = values.slice(offset);
            else if (mod === "limit") values = values.slice(0, limit);
            else if (mod === "reversed") values = [...values].reverse();
          }
          state.continuations.set(node.key, offset + values.length);
        } else {
          values =
            node._tag === "For"
              ? values.slice(offset).slice(0, limit)
              : values.slice(offset, offset + limit);
          if (node._tag === "For") state.continuations.set(node.key, offset + values.length);
          if (node._tag === "For" && node.reversed) values = [...values].reverse();
        }
        const cols =
          node._tag === "TableRow" && node.cols
            ? Number(
                node.cols._tag === "Literal" && node.cols.value === null
                  ? undefined
                  : (yield* ev(node.cols)) || values.length,
              )
            : values.length;
        for (let index = 0; index < values.length; index++) {
          if (++state.iterations > state.config.maxIterations)
            yield* perform(
              Effect.fail(
                new RenderError({
                  code: "ResourceLimitExceeded",
                  message: "Iteration limit exceeded",
                  span: node.span,
                }),
              ),
            );
          // Empty bodies still need an interruption boundary during large loops.
          if (state.iterations % 256 === 0) yield* perform(Effect.yieldNow);
          state.scopes.push({
            [node.name]: values[index]!,
            [node._tag === "TableRow" ? "tablerowloop" : "forloop"]: {
              ...loopInfo(index, values.length, node.loopName),
              ...(node._tag === "TableRow"
                ? {
                    row: Math.floor(index / cols) + 1,
                    col: (index % cols) + 1,
                    col0: index % cols,
                    col_first: index % cols === 0,
                    col_last: (index % cols) + 1 === cols,
                  }
                : {}),
            },
          });
          let stopped = false;
          try {
            if (node._tag === "TableRow")
              yield* emit(
                (index % cols === 0 ? `<tr class="row${Math.floor(index / cols) + 1}">` : "") +
                  `<td class="col${(index % cols) + 1}">`,
              );
            yield* nodes(node.body, state, registry, tags, node._tag === "TableRow");
            if (node._tag === "TableRow")
              yield* emit(
                `</td>${(index + 1) % cols === 0 || index === values.length - 1 ? "</tr>" : ""}`,
              );
          } finally {
            state.scopes.pop();
            if (node._tag === "For") {
              stopped = state.control === "break";
              state.control = undefined;
            }
          }
          if (stopped) break;
        }
        break;
      }
      case "Block": {
        if (state.layoutStore) {
          state.layoutBlocks.set(node.name, node.body);
          break;
        }
        const override = state.layoutBlocks.get(node.name);
        if (!override) {
          yield* nodes(node.body, state, registry, tags);
          break;
        }
        const parent = yield* bufferBounded(
          nodes(node.body, state, registry, tags),
          state,
          node.span,
          "layout",
        );
        state.scopes.push({ block: { super: parent } });
        try {
          yield* nodes(override, state, registry, tags);
        } finally {
          state.scopes.pop();
        }
        break;
      }
      case "Layout": {
        if (!node.template) {
          yield* nodes(node.body, state, registry, tags);
          break;
        }
        if (state.depth >= state.config.maxDepth)
          yield* perform(
            Effect.fail(
              new RenderError({
                code: "ResourceLimitExceeded",
                message: "Template recursion limit exceeded",
                span: node.span,
              }),
            ),
          );
        const name = yield* resolveTemplateName(node.template, state, registry, tags, node.span);
        const previousStore = state.layoutStore;
        const previousBlocks = state.layoutBlocks;
        state.layoutStore = true;
        state.layoutBlocks = new Map();
        try {
          let html: string;
          try {
            html = yield* bufferBounded(
              nodes(node.body, state, registry, tags),
              state,
              node.span,
              "layout",
            );
          } finally {
            state.layoutStore = previousStore;
          }
          const blocks = state.layoutBlocks;
          if (!blocks.has("")) blocks.set("", [{ _tag: "Text", value: html, span: node.span }]);
          for (const [key, value] of previousBlocks) blocks.set(key, value);
          const args: Record<string, Value> = Object.create(null);
          for (const [key, value] of Object.entries(node.args))
            args[key] = (yield* ev(value)) ?? null;
          const loader = yield* perform(TemplateLoader);
          const source = yield* perform(
            Effect.suspend(() => loader.load(name, node.span.sourceId, "layout")),
          );
          const document = yield* perform(parseLoadedSource(source, state, registry, tags));
          state.scopes.push(args);
          state.depth++;
          try {
            yield* nodes(document.body, state, registry, tags);
          } finally {
            state.scopes.pop();
            state.depth--;
          }
        } finally {
          state.layoutStore = previousStore;
          state.layoutBlocks = previousBlocks;
        }
        break;
      }
      case "Partial": {
        if (state.depth >= state.config.maxDepth)
          yield* perform(
            Effect.fail(
              new RenderError({
                code: "ResourceLimitExceeded",
                message: "Template recursion limit exceeded",
                span: node.span,
              }),
            ),
          );
        const name = yield* resolveTemplateName(node.template, state, registry, tags, node.span);
        const args: Record<string, Value> = Object.create(null);
        for (const [key, value] of Object.entries(node.args))
          args[key] = (yield* ev(value)) ?? null;
        if (node.with) args[node.with.alias ?? name] = (yield* ev(node.with.value)) ?? null;
        const collection = node.for ? yield* ev(node.for.value) : null;
        const items = node.for
          ? node.mode === "include" && collection != null && !isArray(collection)
            ? [collection]
            : enumerable(collection)
          : [null];
        if (!items.length) break;
        const loader = yield* perform(TemplateLoader);
        const source = yield* perform(
          Effect.suspend(() => loader.load(name, node.span.sourceId, node.mode)),
        );
        const document = yield* perform(parseLoadedSource(source, state, registry, tags));
        const old = state.scopes;
        const oldCycles = state.cycles;
        const oldContinuations = state.continuations;
        const oldControl = state.control;
        state.scopes =
          node.mode === "render" ? [old[0]!, Object.create(null), args] : [...old, args];
        if (node.mode === "render") {
          state.cycles = new Map();
          state.continuations = new Map();
        }
        state.depth++;
        try {
          for (let index = 0; index < items.length; index++) {
            if (node.for) {
              if (++state.iterations > state.config.maxIterations)
                yield* perform(
                  Effect.fail(
                    new RenderError({
                      code: "ResourceLimitExceeded",
                      message: "Iteration limit exceeded",
                      span: node.span,
                    }),
                  ),
                );
              if (state.iterations % 256 === 0) yield* perform(Effect.yieldNow);
              // For render, the pinned oracle binds an omitted for-alias to the literal key "undefined".
              args[node.for.alias ?? (node.mode === "include" ? name : "undefined")] =
                items[index]!;
              if (node.mode === "render") args.forloop = loopInfo(index, items.length);
            }
            yield* nodes(document.body, state, registry, tags);
            if (state.control) break;
          }
        } finally {
          state.scopes = old;
          state.cycles = oldCycles;
          state.continuations = oldContinuations;
          if (node.mode === "render") state.control = oldControl;
          state.depth--;
        }
        break;
      }
      case "CustomTag": {
        const tag = tags.tags.get(node.name);
        if (!tag)
          yield* perform(
            Effect.fail(
              new RenderError({
                code: "UnknownTag",
                message: `Unknown tag: ${node.name}`,
                span: node.span,
              }),
            ),
          );
        if (tag!.kind !== node.kind)
          yield* perform(
            Effect.fail(
              new RenderError({
                code: "InvalidOperation",
                message: `Tag '${node.name}' expected ${tag!.kind} syntax`,
                span: node.span,
              }),
            ),
          );
        const parsed = tag!.rawArgsOnly
          ? undefined
          : parseTagArgs(node.rawArgs, node.argsSpan, state.groupedExpressions);
        const args: Value[] = [];
        const named: Record<string, Value> = Object.create(null);
        if (parsed) {
          for (const expr of parsed.positional) {
            args.push((yield* ev(expr)) ?? null);
          }
          for (const [key, expr] of Object.entries(parsed.named)) {
            named[key] = (yield* ev(expr)) ?? null;
          }
        }
        const capturedContext = yield* perform(Effect.context<RF | RT | TemplateLoader>());
        const evaluateExpr = (
          expr: string | Expression,
        ): Effect.Effect<Value | undefined, TagEvalError> =>
          Effect.suspend(() => {
            if (typeof expr === "string") {
              return Effect.try({
                try: () => embeddedExpression(expr, node.argsSpan, state.groupedExpressions),
                catch: (error) => {
                  if (error instanceof ParseError) return error;
                  throw error;
                },
              }).pipe(
                Effect.flatMap(
                  (astExpr) =>
                    runEvaluation(evaluate(astExpr, state, registry)).pipe(
                      Effect.provide(capturedContext),
                    ) as Effect.Effect<Value | undefined, TagEvalError>,
                ),
              );
            }
            return runEvaluation(evaluate(expr, state, registry)).pipe(
              Effect.provide(capturedContext),
            ) as Effect.Effect<Value | undefined, TagEvalError>;
          });
        const baseCtx = {
          name: node.name,
          rawArgs: node.rawArgs,
          args,
          named,
          span: node.span,
          argsSpan: node.argsSpan,
          scope: snapshotScope(state),
          get: (key: string) => get(state, key),
          set: (key: string, value: Value) => {
            state.scopes[2]![key] = value;
          },
          evaluate: evaluateExpr,
          config: state.config,
        };
        const runEffect =
          tag!.kind === "inline"
            ? tag!.run({ ...baseCtx, kind: "inline" })
            : tag!.run({
                ...baseCtx,
                kind: "block",
                body: node.body ?? [],
                renderBody: (
                  locals?: Readonly<Record<string, Value>>,
                ): Effect.Effect<string, TagRuntimeError> =>
                  Effect.suspend(() => {
                    if (locals) state.scopes.push({ ...locals });
                    return runEvaluation(
                      bufferBounded(
                        nodes(node.body ?? [], state, registry, tags),
                        state,
                        node.span,
                        "capture",
                      ),
                    ).pipe(
                      Effect.provide(capturedContext),
                      Effect.ensuring(
                        Effect.sync(() => {
                          if (locals) state.scopes.pop();
                        }),
                      ),
                    ) as Effect.Effect<string, TagRuntimeError>;
                  }),
              });
        const result = yield* perform(
          Effect.suspend(() =>
            runEffect.pipe(
              Effect.mapError((error): Failure<EF, ET> =>
                isTagRuntimeError(error)
                  ? (error as Failure<EF, ET>)
                  : new TagFailure({
                      name: node.name,
                      cause: error as ET,
                      span: node.span,
                    }),
              ),
            ),
          ),
        );
        if (typeof result === "string" && result.length > 0) {
          yield* emit(result);
        }
        break;
      }
    }
  }
}

function initialize(document: Document, context: unknown) {
  return Effect.gen(function* () {
    const supplied = yield* RenderConfig;
    const config = {
      ...supplied,
      maxSteps: Math.min(
        supplied.maxSteps,
        supplied.renderLimit === undefined
          ? supplied.maxSteps
          : Math.max(1, Math.ceil(supplied.renderLimit * 1000)),
      ),
    };
    const at = { sourceId: document.source.id, start: 0, end: document.source.text.length };
    for (const key of Object.keys(config))
      if (!Object.hasOwn(defaults, key))
        return yield* Effect.fail(
          new RenderError({
            code: "InvalidOperation",
            message: `Unsupported render option: ${key}`,
            span: at,
          }),
        );
    for (const key of ["maxSteps", "maxIterations", "maxOutputBytes", "maxDepth"] as const) {
      if (!Number.isSafeInteger(config[key]) || config[key] < 1)
        return yield* Effect.fail(
          new RenderError({
            code: "InvalidOperation",
            message: `Invalid limit: ${key}`,
            span: at,
          }),
        );
    }
    if (
      config.maxRenderMs !== undefined &&
      (typeof config.maxRenderMs !== "number" ||
        !Number.isFinite(config.maxRenderMs) ||
        config.maxRenderMs <= 0)
    )
      return yield* Effect.fail(
        new RenderError({
          code: "InvalidOperation",
          message: "Invalid limit: maxRenderMs",
          span: at,
        }),
      );
    if (
      config.maxMemory !== undefined &&
      (!Number.isSafeInteger(config.maxMemory) || config.maxMemory < 1)
    )
      return yield* Effect.fail(
        new RenderError({
          code: "InvalidOperation",
          message: "Invalid limit: maxMemory",
          span: at,
        }),
      );
    if (
      config.maxCaptureBytes !== undefined &&
      (!Number.isSafeInteger(config.maxCaptureBytes) || config.maxCaptureBytes < 1)
    )
      return yield* Effect.fail(
        new RenderError({
          code: "InvalidOperation",
          message: "Invalid limit: maxCaptureBytes",
          span: at,
        }),
      );
    for (const key of ["memoryLimit", "renderLimit"] as const)
      if (config[key] !== undefined && (!Number.isFinite(config[key]) || config[key]! < 0))
        return yield* Effect.fail(
          new RenderError({ code: "InvalidOperation", message: `Invalid limit: ${key}`, span: at }),
        );
    if (
      typeof config.preserveTimezones !== "boolean" ||
      (config.locale !== undefined && typeof config.locale !== "string") ||
      typeof config.dateFormat !== "string" ||
      (config.timezoneOffset !== undefined &&
        typeof config.timezoneOffset !== "string" &&
        (typeof config.timezoneOffset !== "number" || !Number.isFinite(config.timezoneOffset)))
    )
      return yield* Effect.fail(
        new RenderError({ code: "InvalidOperation", message: "Invalid date options", span: at }),
      );
    const value = yield* normalize(context, at);
    const globals = yield* normalize(config.globals, at);
    if (
      !value ||
      typeof value !== "object" ||
      isArray(value) ||
      !globals ||
      typeof globals !== "object" ||
      isArray(globals)
    )
      return yield* Effect.fail(
        new RenderError({
          code: "InvalidContext",
          message: "Root context and globals must be records",
          span: at,
        }),
      );
    const clock = yield* Clock.Clock;
    const cache = Option.getOrUndefined(yield* Effect.serviceOption(TemplateCacheService));
    const state: State = {
      scopes: [
        globals as Record<string, Value>,
        value as Record<string, Value>,
        Object.create(null),
      ],
      cycles: new Map(),
      continuations: new Map(),
      steps: 0,
      iterations: 0,
      outputBytes: 0,
      bufferedBytes: 0,
      bufferingDepth: 0,
      memoryAlloc: 0,
      allocationUnits: 0,
      clock,
      deadline:
        config.maxRenderMs !== undefined
          ? clock.currentTimeMillisUnsafe() + config.maxRenderMs
          : undefined,
      cache,
      control: undefined,
      depth: 0,
      filterDepth: 0,
      lenientDepth: 0,
      layoutStore: false,
      layoutBlocks: new Map(),
      groupedExpressions: document.groupedExpressions ?? false,
      whitespace: {
        ...document.whitespace,
        ...(document.parseLimit === undefined ? {} : { parseLimit: document.parseLimit }),
      },
      delimiters: document.delimiters ?? {},
      config,
    };
    return state;
  });
}

export function renderStream(
  document: Document,
  context?: unknown,
): Stream.Stream<string, Failure<never>, RenderConfig | TemplateLoader>;
export function renderStream<EF, RF>(
  document: Document,
  context: unknown,
  registry: Registry<EF, RF>,
): Stream.Stream<string, Failure<EF>, RF | RenderConfig | TemplateLoader>;
export function renderStream<ET, RT>(
  document: Document,
  context: unknown,
  registry: undefined,
  tags: TagRegistry<ET, RT>,
): Stream.Stream<string, Failure<never, ET>, RT | RenderConfig | TemplateLoader>;
export function renderStream<EF, RF, ET, RT>(
  document: Document,
  context: unknown,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
): Stream.Stream<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader>;
export function renderStream<EF = never, RF = never, ET = never, RT = never>(
  document: Document,
  context: unknown = {},
  registry: Registry<EF | BuiltinFilterError, RF> = builtins,
  tags: TagRegistry<ET, RT> = emptyTags as TagRegistry<ET, RT>,
): Stream.Stream<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const state = yield* initialize(document, context);
      const iterator = nodes(document.body, state, registry, tags);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          iterator.return();
        }),
      );
      let pending:
        | IteratorResult<
            string | Effect.Effect<unknown, Failure<EF, ET>, RF | RT | TemplateLoader>,
            void
          >
        | undefined;
      const pull = Effect.gen(function* () {
        const chunks: string[] = [];
        let characters = 0;
        while (true) {
          const next = pending ?? iterator.next();
          pending = undefined;
          if (next.done) {
            if (chunks.length) return chunks as [string, ...string[]];
            return yield* Effect.fail(Cause.Done());
          }
          if (typeof next.value === "string") {
            chunks.push(next.value);
            characters += next.value.length;
            // Bound both tiny outputs and large pure runs. No producer fiber or queue.
            if (chunks.length >= 128 || characters >= 16_384)
              return chunks as [string, ...string[]];
          } else {
            // Emit prior output before executing effects (including failures), so
            // taking a prefix never starts a later filter or template load.
            if (chunks.length) {
              pending = next;
              return chunks as [string, ...string[]];
            }
            const value = yield* next.value;
            pending = iterator.next(value);
          }
        }
      });
      return Stream.fromPull(Effect.succeed(pull));
    }),
  ).pipe(
    Stream.withSpan("liquid.renderStream", {
      attributes: {
        "liquid.source_id": document.source.id,
        "liquid.nodes": document.body.length,
      },
    }),
  );
}

export function render(
  document: Document,
  context?: unknown,
): Effect.Effect<string, Failure<never>, RenderConfig | TemplateLoader>;
export function render<EF, RF>(
  document: Document,
  context: unknown,
  registry: Registry<EF, RF>,
): Effect.Effect<string, Failure<EF>, RF | RenderConfig | TemplateLoader>;
export function render<ET, RT>(
  document: Document,
  context: unknown,
  registry: undefined,
  tags: TagRegistry<ET, RT>,
): Effect.Effect<string, Failure<never, ET>, RT | RenderConfig | TemplateLoader>;
export function render<EF, RF, ET, RT>(
  document: Document,
  context: unknown,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
): Effect.Effect<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader>;
export function render<EF = never, RF = never, ET = never, RT = never>(
  document: Document,
  context: unknown = {},
  registry: Registry<EF | BuiltinFilterError, RF> = builtins,
  tags: TagRegistry<ET, RT> = emptyTags as TagRegistry<ET, RT>,
): Effect.Effect<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader> {
  return Effect.gen(function* () {
    const state = yield* initialize(document, context);
    const iterator = collectTopLevel(nodes(document.body, state, registry, tags));
    return yield* Effect.gen(function* () {
      let input: unknown;
      while (true) {
        const next = iterator.next(input);
        if (next.done) return next.value;
        input = yield* next.value;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          iterator.return("");
        }),
      ),
    );
  }).pipe(
    Effect.withSpan("liquid.render", {
      attributes: {
        "liquid.source_id": document.source.id,
        "liquid.nodes": document.body.length,
      },
    }),
  );
}
