import { Effect } from "effect";
import type { BuiltinFilterError } from "./Diagnostic.js";
import type { Filter, Signature } from "./Filter.js";
import { numeric, type Value } from "./Value.js";

const number = (v: Value | undefined) => numeric(v) || 0;
const entries: [string, Filter<BuiltinFilterError>][] = [];
const define = (
  name: string,
  signature: Signature,
  run: (v: Value, a: readonly Value[]) => Value | undefined,
) => entries.push([name, { signature, run: (v, a) => Effect.sync(() => run(v, a)) }]);

for (const [name, fn] of Object.entries({
  plus: (a: number, b: number) => a + b,
  minus: (a: number, b: number) => a - b,
  times: (a: number, b: number) => a * b,
  modulo: (a: number, b: number) => ((a % b) + b) % b,
  at_least: Math.max,
  at_most: Math.min,
}))
  define(
    name,
    {
      input: "number",
      output: "number",
      argument: "number",
      positionalArguments: ["number"],
      minArgs: 1,
      maxArgs: 1,
      coercion: { input: "number", arguments: ["number"] },
    },
    (v, a) => fn(number(v), number(a[0])),
  );

define(
  "divided_by",
  {
    input: "number",
    output: "number",
    positionalArguments: ["number", "boolean"],
    minArgs: 1,
    maxArgs: 2,
    coercion: { input: "number", arguments: ["number", "boolean"] },
  },
  (v, a) => {
    const quotient = number(v) / number(a[0]);
    return number(a[1]) ? Math.floor(quotient) : quotient;
  },
);

for (const [name, fn] of Object.entries({
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
}))
  define(
    name,
    { input: "number", output: "number", minArgs: 0, maxArgs: 0, coercion: { input: "number" } },
    (v) => fn(number(v)),
  );

define(
  "round",
  {
    input: "number",
    output: "number",
    argument: "number",
    positionalArguments: ["number"],
    minArgs: 0,
    maxArgs: 1,
    coercion: { input: "number", arguments: ["number"] },
  },
  (v, a) => {
    const scale = 10 ** number(a[0]);
    const scaled = number(v) * scale;
    // Compensate for binary multiplication error at decimal ties, then round
    // the magnitude so negative ties also round away from zero.
    return (Math.sign(scaled) * Math.round(Math.abs(scaled) * (1 + Number.EPSILON))) / scale;
  },
);

export const filters: readonly (readonly [string, Filter<BuiltinFilterError>])[] = entries;
