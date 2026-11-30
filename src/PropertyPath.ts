import type { Expression } from "./Ast.js";
import { ParseError } from "./Diagnostic.js";
import { readExpression } from "./ExpressionParser.js";
import { make, span } from "./Source.js";
import { lookup, type Value } from "./Value.js";

export type PropertyLookupResult =
  | { readonly found: true; readonly value: Value }
  | { readonly found: false; readonly value: undefined };

export interface PropertyPath {
  readonly segments: readonly Expression[];
}

const MISSING: PropertyLookupResult = { found: false, value: undefined };
const MAX_KEY_DEPTH = 32;
const EMPTY_SPAN = span("property-path", 0, 0);

/** Normalize unquoted dotted numeric indices (e.g. `a.0.1` -> `a["0"]["1"]`) outside string literals. */
function normalizeDottedIndices(path: string): string {
  let result = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < path.length; i++) {
    const ch = path[i]!;
    if (quote) {
      result += ch;
      if (ch === "\\" && i + 1 < path.length) {
        result += path[++i]!;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      result += ch;
      continue;
    }
    if (ch === "." && i + 1 < path.length && /\d/.test(path[i + 1]!)) {
      let end = i + 1;
      while (end < path.length && /\d/.test(path[end]!)) end++;
      const next = path[end];
      if (next === undefined || next === "." || next === "[") {
        result += `["${path.slice(i + 1, end)}"]`;
        i = end - 1;
        continue;
      }
    }
    result += ch;
  }
  return result;
}

/** Parse a property path supporting dot keys, quoted/numeric brackets, and nested dynamic keys. */
export function parsePropertyPath(path: string): PropertyPath | undefined {
  if (!path) {
    return { segments: [{ _tag: "Literal", value: "", span: EMPTY_SPAN }] };
  }
  const source = normalizeDottedIndices(`value${path.startsWith("[") ? "" : "."}${path}`);
  try {
    const parsed = readExpression(make(source));
    if (parsed._tag === "Lookup" && parsed.root === "value") {
      return { segments: parsed.segments };
    }
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
  }
  // Preserve dot-separated literal keys containing characters outside Liquid identifiers
  // (e.g. spaces) when no bracket/quote syntax is present.
  if (!/[[\]'"]/.test(path)) {
    return {
      segments: path.split(".").map((part) => ({
        _tag: "Literal",
        value: part,
        span: EMPTY_SPAN,
      })),
    };
  }
  return undefined;
}

function evaluateSegment(item: Value, expr: Expression, depth: number): Value | undefined {
  if (depth > MAX_KEY_DEPTH) return undefined;
  switch (expr._tag) {
    case "Literal":
      return expr.value;
    case "Lookup": {
      let current: Value | undefined = lookup(item, expr.root);
      for (const segment of expr.segments) {
        if (current === undefined) return undefined;
        const key = evaluateSegment(item, segment, depth + 1);
        if (key === undefined) return undefined;
        current = lookup(current, key);
      }
      return current;
    }
    case "SelfLookup": {
      let current: Value | undefined = item;
      for (const segment of expr.segments) {
        if (current === undefined) return undefined;
        const key = evaluateSegment(item, segment, depth + 1);
        if (key === undefined) return undefined;
        current = lookup(current, key);
      }
      return current;
    }
    case "Access": {
      let current: Value | undefined = evaluateSegment(item, expr.receiver, depth + 1);
      for (const segment of expr.segments) {
        if (current === undefined) return undefined;
        const key = evaluateSegment(item, segment, depth + 1);
        if (key === undefined) return undefined;
        current = lookup(current, key);
      }
      return current;
    }
    default:
      return undefined;
  }
}

/** Resolve a compiled property path against an item, distinguishing missing properties from explicit nil. */
export function resolvePropertyPath(
  item: Value,
  path: PropertyPath | undefined,
): PropertyLookupResult {
  if (!path) return MISSING;
  let current: Value | undefined = item;
  for (const segment of path.segments) {
    if (current === undefined) return MISSING;
    const key = evaluateSegment(item, segment, 0);
    if (key === undefined) return MISSING;
    current = lookup(current, key);
  }
  return current === undefined ? MISSING : { found: true, value: current };
}

/** Parse and resolve a property path in one step. */
export function readPropertyPath(item: Value, path: string): PropertyLookupResult {
  return resolvePropertyPath(item, parsePropertyPath(path));
}

/** Evaluate a compiled property path, returning `null` for explicit nil and `undefined` for missing. */
export function evaluatePropertyPath(
  item: Value,
  path: PropertyPath | undefined,
): Value | undefined {
  const resolved = resolvePropertyPath(item, path);
  return resolved.found ? resolved.value : undefined;
}

/** Decode static dot and bracket keys; dynamic keys require an evaluation context. */
export function propertyKeys(path: string): readonly (string | number)[] | undefined {
  const parsed = parsePropertyPath(path);
  if (!parsed) return undefined;
  const result: (string | number)[] = [];
  for (const segment of parsed.segments) {
    if (
      segment._tag !== "Literal" ||
      (typeof segment.value !== "string" && typeof segment.value !== "number")
    )
      return undefined;
    result.push(segment.value);
  }
  return result;
}
