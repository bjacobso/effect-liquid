import { Effect } from "effect";
import { filters as base64Filters } from "./Base64Filters.js";
import { filters as collectionFilters } from "./CollectionFilters.js";
import { filters as cryptoFilters } from "./CryptoFilters.js";
import { filters as dateFilters } from "./DateFilters.js";
import type { BuiltinFilterError } from "./Diagnostic.js";
import {
  empty as emptyRegistry,
  type Filter,
  type FilterCallContext,
  merge as mergeRegistry,
  type PipeableRegistry,
  type Signature,
} from "./Filter.js";
import { filters as mathFilters } from "./MathFilters.js";
import { filters as stringFilters } from "./StringFilters.js";
import { filters as urlFilters } from "./UrlFilters.js";
import { empty, isArray, numeric, stringify, type Value } from "./Value.js";

function buildEntries(): [string, Filter<BuiltinFilterError>][] {
  const entries: [string, Filter<BuiltinFilterError>][] = [
    ...stringFilters,
    ...urlFilters,
    ...base64Filters,
    ...cryptoFilters,
    ...dateFilters,
    ...mathFilters,
    ...collectionFilters,
  ].map(([name, filter]) => [name, filter]);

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

  define(
    "default",
    {
      input: "any",
      output: "input",
      minArgs: 1,
      maxArgs: 1,
      positionalArguments: ["any"],
      namedArguments: { allow_false: "boolean" },
      coercion: { input: "none", arguments: ["none"] },
      defaultBehavior: { fallbackOn: ["nil", "empty", "false"], allowFalseOption: "allow_false" },
    },
    (v, a, n) =>
      v === null ||
      ((typeof v === "string" || isArray(v)) && empty(v)) ||
      (v === false && n.allow_false !== true)
        ? (a[0] ?? null)
        : v,
  );

  define(
    "raw",
    { input: "any", output: "input", minArgs: 0, maxArgs: 0, coercion: { input: "none" } },
    (v) => v,
  );

  for (const name of ["json", "jsonify", "inspect"])
    define(
      name,
      {
        input: "any",
        output: "string",
        minArgs: 0,
        maxArgs: 1,
        positionalArguments: ["any"],
        coercion: { input: "none", arguments: ["none"] },
      },
      (v, a) =>
        JSON.stringify(
          v,
          null,
          typeof a[0] === "string" || typeof a[0] === "number" ? a[0] : undefined,
        ),
    );

  define(
    "to_integer",
    { input: "any", output: "number", minArgs: 0, maxArgs: 0, coercion: { input: "number" } },
    (v) => numeric(v),
  );

  for (const operation of ["where", "reject", "find", "find_index", "has", "group_by"] as const)
    entries.push([
      `${operation}_exp`,
      {
        expression: operation,
        signature: {
          input: "any",
          output:
            operation === "where" || operation === "reject" || operation === "group_by"
              ? "array"
              : operation === "has"
                ? "boolean"
                : "unknown",
          minArgs: 2,
          maxArgs: 2,
          argument: "string",
          positionalArguments: ["string", "string"],
          coercion: { input: "array", arguments: ["none", "none"] },
        },
      },
    ]);

  return entries;
}

const allocatingArrays = new Set([
  "reverse",
  "sort",
  "sort_natural",
  "uniq",
  "compact",
  "where",
  "reject",
  "map",
  "concat",
  "pop",
  "shift",
  "push",
  "unshift",
]);
const lengthOf = (value: Value | undefined): number =>
  isArray(value) ? value.length : value == null ? 0 : 1;
function allocation(name: string, value: Value, args: readonly Value[]): number {
  if (allocatingArrays.has(name)) {
    const size = lengthOf(value);
    return name === "concat"
      ? size + lengthOf(args[0])
      : name === "push" || name === "unshift"
        ? size + args.length
        : size;
  }
  if (name === "slice")
    return Math.min(
      isArray(value) ? value.length : stringify(value).length,
      args.length < 2 || args[1] == null ? 1 : Math.max(0, numeric(args[1])),
    );
  const text = stringify(value);
  if (name === "split") return text.length;
  if (name === "replace") {
    const pattern = stringify(args[0]),
      replacement = stringify(args[1]);
    const count = pattern ? Math.floor(text.length / pattern.length) : text.length;
    return text.length + count * Math.max(0, replacement.length - pattern.length);
  }
  if (name === "append" || name === "prepend") return text.length + stringify(args[0]).length;
  if (name === "join")
    return isArray(value)
      ? value.reduce<number>((sum, item) => sum + stringify(item).length, 0) +
          Math.max(0, value.length - 1) * stringify(args[0] ?? " ").length
      : text.length;
  if (name === "escape" || name === "escape_once" || name === "xml_escape") return text.length * 6;
  return text.length;
}
const preserveProvenance = new Set([
  "reverse",
  "sort",
  "sort_natural",
  "uniq",
  "compact",
  "where",
  "reject",
  "where_exp",
  "reject_exp",
]);

function buildRegistry(): PipeableRegistry<BuiltinFilterError> {
  return mergeRegistry(emptyRegistry, {
    filters: new Map(
      buildEntries().map(([name, filter]) => [
        name,
        {
          ...filter,
          ...("expression" in filter
            ? {}
            : {
                allocation:
                  filter.allocation ??
                  ((value: Value, args: readonly Value[]) => allocation(name, value, args)),
              }),
          analysis: {
            provenance: preserveProvenance.has(name)
              ? "input"
              : filter.signature?.output === "string" || filter.signature?.output === "number"
                ? "independent"
                : "unknown",
          },
        },
      ]),
    ),
  });
}

export const registry: PipeableRegistry<BuiltinFilterError> = /*#__PURE__*/ buildRegistry();
