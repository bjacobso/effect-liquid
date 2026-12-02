import { Effect, Random } from "effect";
import type { BuiltinFilterError } from "./Diagnostic.js";
import type { Filter, FilterCallContext, Signature } from "./Filter.js";
import { evaluatePropertyPath, parsePropertyPath } from "./PropertyPath.js";
import {
  blank,
  empty,
  hostString,
  isArray,
  numeric,
  stringify,
  truthy,
  type Value,
} from "./Value.js";

const entries: [string, Filter<BuiltinFilterError>][] = [];
const define = (
  name: string,
  signature: Signature,
  run: (
    v: Value,
    a: readonly Value[],
    n: Readonly<Record<string, Value>>,
    context?: FilterCallContext,
  ) => Value | undefined,
) =>
  entries.push([
    name,
    { signature, run: (v, a, n, context) => Effect.sync(() => run(v, a, n, context)) },
  ]);

// These filters coerce nil to an empty sequence and scalars to one item.
function array(value: Value | undefined): readonly Value[] {
  return value == null ? [] : isArray(value) ? value : [value];
}

function propertyReader(path: Value | undefined): (value: Value) => Value | undefined {
  const parsed = parsePropertyPath(stringify(path));
  return (value) => evaluatePropertyPath(value, parsed);
}

function split(value: Value, separator: Value | undefined): readonly Value[] {
  const text = stringify(value);
  if (!text) return [];
  const result = text.split(stringify(separator));
  while (result.at(-1) === "") result.pop();
  return result;
}

function same(left: Value | undefined, right: Value | undefined): boolean {
  if (right === undefined) return left === undefined;
  if (left == null && right === null) return true;
  if (isArray(left) && isArray(right))
    return left.length === right.length && left.every((value, i) => same(value, right[i]));
  return left === right;
}

define(
  "join",
  {
    input: "any",
    output: "string",
    minArgs: 0,
    maxArgs: 1,
    argument: "string",
    positionalArguments: ["string"],
    coercion: { input: "array", arguments: ["string"] },
  },
  (v, a) =>
    array(v)
      .map(hostString)
      .join(a[0] == null ? " " : stringify(a[0])),
);

define(
  "split",
  {
    input: "any",
    output: "array",
    minArgs: 1,
    maxArgs: 1,
    argument: "string",
    positionalArguments: ["string"],
    coercion: { input: "string", arguments: ["string"] },
  },
  (v, a) => split(v, a[0]),
);

define(
  "size",
  { input: "any", output: "number", minArgs: 0, maxArgs: 0, coercion: { input: "none" } },
  (v) => (typeof v === "string" || isArray(v) ? v.length : 0),
);

define(
  "first",
  { input: "any", output: "unknown", minArgs: 0, maxArgs: 0, coercion: { input: "none" } },
  (v) => (isArray(v) || typeof v === "string" ? (v[0] ?? null) : null),
);

define(
  "last",
  { input: "any", output: "unknown", minArgs: 0, maxArgs: 0, coercion: { input: "none" } },
  (v) => (isArray(v) || typeof v === "string" ? (v[v.length - 1] ?? null) : null),
);

define(
  "reverse",
  { input: "any", output: "array", minArgs: 0, maxArgs: 0, coercion: { input: "array" } },
  (v) => [...array(v)].reverse(),
);

define(
  "map",
  {
    input: "any",
    output: "array",
    minArgs: 1,
    maxArgs: 1,
    argument: "string",
    positionalArguments: ["string"],
    coercion: { input: "array", arguments: ["string"] },
  },
  (v, a) => {
    const read = propertyReader(a[0]);
    return array(v).map((item) => read(item) ?? null);
  },
);

for (const name of ["sort", "sort_natural"] as const)
  define(
    name,
    {
      input: "any",
      output: "array",
      minArgs: 0,
      maxArgs: 1,
      argument: "string",
      positionalArguments: ["string"],
      coercion: { input: "array", arguments: ["string"] },
    },
    (v, a) => {
      const key = a[0] ? propertyReader(a[0]) : (item: Value) => item;
      return [...array(v)].sort((left, right) => {
        const x = key(left),
          y = key(right);
        if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
        const l =
          name === "sort_natural"
            ? hostString(x).toLowerCase()
            : typeof x === "object"
              ? hostString(x)
              : x;
        const r =
          name === "sort_natural"
            ? hostString(y).toLowerCase()
            : typeof y === "object"
              ? hostString(y)
              : y;
        return l < r ? -1 : l > r ? 1 : 0;
      });
    },
  );

define(
  "sum",
  {
    input: "any",
    output: "number",
    minArgs: 0,
    maxArgs: 1,
    argument: "string",
    positionalArguments: ["string"],
    coercion: { input: "array", arguments: ["string"] },
  },
  (v, a) => {
    const read = a[0] ? propertyReader(a[0]) : (item: Value) => item;
    return array(v).reduce<number>((total, item) => {
      const value = numeric(read(item));
      return total + (Number.isNaN(value) ? 0 : value);
    }, 0);
  },
);

define(
  "compact",
  { input: "any", output: "array", minArgs: 0, maxArgs: 0, coercion: { input: "array" } },
  (v) => array(v).filter((item) => item !== null),
);

define(
  "concat",
  {
    input: "any",
    output: "array",
    minArgs: 0,
    maxArgs: 1,
    positionalArguments: ["any"],
    coercion: { input: "array", arguments: ["array"] },
  },
  (v, a) => [...array(v), ...array(a[0])],
);

define(
  "uniq",
  {
    input: "any",
    output: "array",
    minArgs: 0,
    maxArgs: 1,
    argument: "string",
    positionalArguments: ["string"],
    coercion: { input: "array", arguments: ["string"] },
  },
  (v, a, _named, context) => {
    const items = array(v);
    if (a.length === 0 || a[0] == null || context?.missingArguments[0]) return [...new Set(items)];
    const read = propertyReader(a[0]);
    const seen = new Set<Value | undefined>();
    const result: Value[] = [];
    for (const item of items) {
      const key = read(item);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(item);
      }
    }
    return result;
  },
);

entries.push([
  "sample",
  {
    signature: {
      input: "any",
      output: "unknown",
      minArgs: 0,
      maxArgs: 1,
      argument: "number",
      positionalArguments: ["number"],
      coercion: { input: "none", arguments: ["number"] },
    },
    run: (v, a, _named, context) =>
      Effect.gen(function* () {
        const single = a.length === 0 || context?.missingArguments[0];
        if (v === null) return single ? null : [];
        const pool: Value[] = isArray(v) ? [...v] : [...stringify(v)];
        if (single) {
          if (pool.length === 0) return null;
          const index = yield* Random.nextIntBetween(0, pool.length, { halfOpen: true });
          return pool[index] ?? null;
        }
        const requested = Math.trunc(numeric(a[0]));
        if (Number.isNaN(requested) || requested <= 0 || pool.length === 0) return [];
        const count = Math.min(requested, pool.length);
        for (let i = 0; i < count; i++) {
          const j = yield* Random.nextIntBetween(i, pool.length, { halfOpen: true });
          const temp = pool[i]!;
          pool[i] = pool[j]!;
          pool[j] = temp;
        }
        return pool.slice(0, count);
      }),
  },
]);

define(
  "push",
  {
    input: "any",
    output: "array",
    minArgs: 0,
    maxArgs: 1,
    positionalArguments: ["any"],
    coercion: { input: "array", arguments: ["none"] },
  },
  (v, a) => [...array(v), a[0] ?? null],
);

define(
  "unshift",
  {
    input: "any",
    output: "array",
    minArgs: 0,
    maxArgs: 1,
    positionalArguments: ["any"],
    coercion: { input: "array", arguments: ["none"] },
  },
  (v, a) => [a[0] ?? null, ...array(v)],
);

define(
  "pop",
  { input: "any", output: "array", minArgs: 0, maxArgs: 0, coercion: { input: "array" } },
  (v) => array(v).slice(0, -1),
);

define(
  "shift",
  { input: "any", output: "array", minArgs: 0, maxArgs: 0, coercion: { input: "array" } },
  (v) => array(v).slice(1),
);

define(
  "slice",
  {
    input: "any",
    output: "unknown",
    minArgs: 1,
    maxArgs: 2,
    argument: "number",
    positionalArguments: ["number", "number"],
    coercion: { input: "none", arguments: ["number", "number"] },
  },
  (v, a, _n, context) => {
    if (v === null) return [];
    const value = isArray(v) ? v : stringify(v);
    let start = Math.trunc(numeric(a[0])) || 0;
    const length =
      a.length < 2 || context?.missingArguments[1] ? 1 : Math.trunc(numeric(a[1])) || 0;
    if (start < 0) start += value.length;
    return start < 0 || length < 0
      ? isArray(value)
        ? []
        : ""
      : value.slice(start, start + length);
  },
);

for (const name of ["where", "reject", "find", "find_index", "has"] as const)
  define(
    name,
    {
      input: "any",
      output:
        name === "where" || name === "reject" ? "array" : name === "has" ? "boolean" : "unknown",
      minArgs: 1,
      maxArgs: 2,
      positionalArguments: ["string", "any"],
      coercion: { input: "array", arguments: ["string", "none"] },
    },
    (v, a, _named, context) => {
      const values = array(v);
      const read = propertyReader(a[0]);
      const matches = (item: Value) => {
        const value = read(item);
        if (context?.specialArguments[1] === "empty") return empty(value);
        if (context?.specialArguments[1] === "blank") return blank(value);
        if (context?.jekyllWhere) {
          const expected = context.missingArguments[1] ? undefined : a[1];
          return isArray(value)
            ? value.some((member) => same(member, expected))
            : same(value, expected);
        }
        return a.length < 2 || context?.missingArguments[1] ? truthy(value) : same(value, a[1]);
      };
      if (name === "where" || name === "reject")
        return values.filter((item) => matches(item) === (name === "where"));
      const index = values.findIndex(matches);
      return name === "has"
        ? index >= 0
        : name === "find_index"
          ? index < 0
            ? undefined
            : index
          : values[index];
    },
  );

define(
  "group_by",
  {
    input: "any",
    output: "array",
    minArgs: 1,
    maxArgs: 1,
    argument: "string",
    positionalArguments: ["string"],
    coercion: { input: "array", arguments: ["string"] },
  },
  (v, a) => {
    const read = propertyReader(a[0]);
    const groups = new Map<Value | undefined, Value[]>();
    const values: readonly Value[] = isArray(v)
      ? v
      : typeof v === "string"
        ? v
          ? [v]
          : []
        : v && typeof v === "object"
          ? Object.entries(v).map(([key, item]) => [key, item])
          : [];
    for (const item of values) {
      const key = read(item);
      const members = groups.get(key);
      if (members) members.push(item);
      else groups.set(key, [item]);
    }
    return [...groups].map(([name, items]) => ({
      ...(name === undefined ? {} : { name }),
      items,
    }));
  },
);

export const filters: readonly (readonly [string, Filter<BuiltinFilterError>])[] = entries;
