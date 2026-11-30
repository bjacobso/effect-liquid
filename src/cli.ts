#!/usr/bin/env node
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import * as Liquid from "./Liquid.js";
import { fileLoader } from "./node.js";
import * as Render from "./Render.js";
import { isType } from "./Type.js";

const usage =
  "Usage: effect-liquid <parse|analyze|render|check> <file|-> [--context file.json] [--contract file.json] [--root dir] [--extname ext]\nOutputs JSON; exit 0 success, 1 findings/failure, 2 usage error.";
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(`${usage}\n`);
  process.exit(0);
}
const allowedCommands = new Set(["parse", "analyze", "render", "check"]);
const allowedFlags = new Set(["--context", "--contract", "--root", "--extname"]);
const [command, file, ...flags] = args;
const options = new Map<string, string>();
let invalidUsage = !command || !allowedCommands.has(command) || !file || flags.length % 2 !== 0;
if (!invalidUsage) {
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i]!;
    const value = flags[i + 1]!;
    if (!allowedFlags.has(flag) || options.has(flag)) {
      invalidUsage = true;
      break;
    }
    options.set(flag, value);
  }
}
if (
  invalidUsage ||
  (options.has("--extname") && !options.has("--root")) ||
  (command === "parse" && options.has("--root"))
) {
  process.stderr.write(`${usage}\n`);
  process.exit(2);
}
const root = options.get("--root");
const extname = options.get("--extname") ?? "";
const read = (name: string) =>
  Effect.tryPromise({
    try: () => readFile(name, "utf8"),
    catch: (error) => ({ code: "ReadError", message: String(error) }),
  });
const json = (text: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => ({ code: "InvalidJSON", message: "Invalid JSON document" }),
  });
const resolveDocumentId = (name: string) =>
  name === "-" || root === undefined
    ? Effect.succeed(name)
    : Effect.tryPromise({
        try: () => realpath(name).catch(() => resolve(name)),
        catch: () => ({ code: "ReadError", message: `Cannot resolve path: ${name}` }),
      });
const input =
  file === "-"
    ? Effect.tryPromise({
        try: async () => {
          let text = "";
          for await (const chunk of process.stdin) {
            text += String(chunk);
            if (text.length > 1_000_000) throw new Error("Source length limit exceeded");
          }
          return text;
        },
        catch: (error) => ({ code: "ReadError", message: String(error) }),
      })
    : read(file!);
const serviceLayer =
  root !== undefined
    ? Layer.merge(
        Render.layer(),
        fileLoader(root, extname).pipe(
          Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        ),
      )
    : Liquid.layer;
const program = Effect.gen(function* () {
  const text = yield* input;
  const id = yield* resolveDocumentId(file!);
  const document = yield* Liquid.parse({ id, text });
  switch (command) {
    case "parse":
      return document;
    case "analyze": {
      if (root !== undefined) {
        const result = yield* Liquid.analyzeProject(document);
        if (result.diagnostics.some((d) => d.severity === "error")) process.exitCode = 1;
        return result;
      }
      return yield* Liquid.analyze(document);
    }
    case "render": {
      const name = options.get("--context");
      const context = name ? yield* Effect.flatMap(read(name), json) : {};
      return { output: yield* Liquid.render(document, context) };
    }
    case "check": {
      const name = options.get("--contract");
      if (!name)
        return yield* Effect.fail({
          code: "MissingContract",
          message: "check requires --contract",
        });
      const contract = yield* Effect.flatMap(read(name), json);
      if (!isType(contract))
        return yield* Effect.fail({
          code: "InvalidContract",
          message: "Expected a serialized effect-liquid/Type contract",
        });
      const result =
        root !== undefined
          ? yield* Liquid.checkProject(document, contract)
          : yield* Liquid.check(document, contract);
      if (!result.passed) process.exitCode = 1;
      return result;
    }
  }
}).pipe(Effect.provide(serviceLayer));
Effect.runPromise(Effect.either(program))
  .then((result) => {
    if (result._tag === "Left") {
      process.exitCode = 1;
      process.stdout.write(`${JSON.stringify({ error: result.left })}\n`);
    } else process.stdout.write(`${JSON.stringify(result.right)}\n`);
  })
  .catch((error) => {
    process.exitCode = 1;
    process.stderr.write(`${String(error)}\n`);
  });
