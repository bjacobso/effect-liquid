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
import { empty, isArray, numeric, type Value } from "./Value.js";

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

export const registry: PipeableRegistry<BuiltinFilterError> = mergeRegistry(emptyRegistry, {
  filters: new Map(entries),
});
