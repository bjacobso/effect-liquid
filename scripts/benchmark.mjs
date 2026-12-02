import { performance } from "node:perf_hooks";
import { Effect, Stream } from "effect";
import * as Liquid from "../dist/Liquid.js";
import * as T from "../dist/Type.js";

const args = process.argv.slice(2);
const checkMode = args.includes("--check");
const scaleIndex = args.indexOf("--budget-scale");
const budgetScale =
  scaleIndex !== -1 && scaleIndex + 1 < args.length && Number(args[scaleIndex + 1]) > 0
    ? Number(args[scaleIndex + 1])
    : 1;

const BASE_BUDGETS = {
  parse: 15,
  render: 250,
  analyze: 10,
  check: 10,
  firstChunk: 25,
};
const MAX_RSS_BYTES = 1024 * 1024 * 1024;

const source = "{% for p in products %}{{p.name | upcase}};{% endfor %}";
const context = { products: Array.from({ length: 100 }, (_, i) => ({ name: `Product ${i}` })) };
const doc = await Effect.runPromise(Liquid.parse(source));
const largeLoopIterations = 10_000;
const loop = await Effect.runPromise(
  Liquid.parse(`{% for i in (1..${largeLoopIterations}) %}{{ i }}{% endfor %}`),
);
const tasks = {
  parse: { effect: Liquid.parse(source) },
  render: { effect: Liquid.render(doc, context), budgetMilliseconds: 20 },
  analyze: { effect: Liquid.analyze(doc) },
  check: {
    effect: Liquid.check(doc, T.record({ products: T.array(T.record({ name: T.string })) })),
  },
  firstChunk: {
    effect: Stream.runCollect(Liquid.renderStream(doc, context).pipe(Stream.take(1))),
  },
  largeLoopRender: {
    effect: Liquid.render(loop),
    iterations: 10,
    warmup: 3,
    budgetMilliseconds: 200,
  },
  largeLoopStream: {
    effect: Stream.runFold(
      Liquid.renderStream(loop),
      () => "",
      (a, b) => a + b,
    ),
    iterations: 10,
    warmup: 3,
    budgetMilliseconds: 200,
  },
};
const results = {};
for (const [name, task] of Object.entries(tasks)) {
  const runnable = task.effect.pipe(Effect.provide(Liquid.layer));
  const iterations = task.iterations ?? 100;
  for (let i = 0; i < (task.warmup ?? 10); i++) await Effect.runPromise(runnable);
  const start = performance.now();
  for (let i = 0; i < iterations; i++) await Effect.runPromise(runnable);
  const millisecondsPerIteration = (performance.now() - start) / iterations;
  results[name] = {
    iterations,
    millisecondsPerIteration,
    ...(task.budgetMilliseconds === undefined
      ? {}
      : {
          budgetMilliseconds: task.budgetMilliseconds,
          withinBudget: millisecondsPerIteration < task.budgetMilliseconds,
        }),
  };
}
const rssBytes = process.memoryUsage().rss;
const report = {
  runtime: process.version,
  sourceCodeUnits: source.length,
  products: context.products.length,
  largeLoopIterations,
  results,
  rssBytes,
};

if (checkMode) {
  const budgets = Object.fromEntries(
    Object.entries(BASE_BUDGETS).map(([k, v]) => [k, v * budgetScale]),
  );
  const maxRssBytes = Math.round(MAX_RSS_BYTES * budgetScale);
  const violations = [];
  for (const [name, limitMs] of Object.entries(budgets)) {
    const actualMs = results[name]?.millisecondsPerIteration ?? Number.POSITIVE_INFINITY;
    if (actualMs > limitMs) {
      violations.push({ metric: name, actualMs, limitMs });
    }
  }
  for (const [name, result] of Object.entries(results)) {
    if (result.budgetMilliseconds !== undefined) {
      const scaledLimit = result.budgetMilliseconds * budgetScale;
      if (result.millisecondsPerIteration > scaledLimit) {
        violations.push({
          metric: name,
          actualMs: result.millisecondsPerIteration,
          limitMs: scaledLimit,
        });
      }
    }
  }
  if (rssBytes > maxRssBytes) {
    violations.push({ metric: "rssBytes", actualBytes: rssBytes, limitBytes: maxRssBytes });
  }
  report.budgetCheck = {
    passed: violations.length === 0,
    budgets,
    maxRssBytes,
    violations,
  };
  if (violations.length > 0) process.exitCode = 1;
} else if (Object.values(results).some((result) => result.withinBudget === false)) {
  process.exitCode = 1;
}

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
