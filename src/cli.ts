#!/usr/bin/env node
import { FileSystem, Path } from "@effect/platform";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Data, Effect, Layer } from "effect";
import * as Liquid from "./Liquid.js";
import { fileLoader } from "./node.js";
import * as Render from "./Render.js";
import { isType } from "./Type.js";

const usage =
  "Usage: effect-liquid <parse|analyze|render|check> <file|-> [--context file.json] [--contract file.json] [--root dir] [--extname ext]\nOutputs JSON; exit 0 success, 1 findings/failure, 2 usage error.";

const MAX_STDIN_LENGTH = 1_000_000;

type CliCommand = "parse" | "analyze" | "render" | "check";

const allowedCommands = new Set<string>(["parse", "analyze", "render", "check"]);
const allowedFlags = new Set<string>(["--context", "--contract", "--root", "--extname"]);

const isAllowedCommand = (value: string): value is CliCommand => allowedCommands.has(value);

export class CliUsageError extends Data.TaggedError("CliUsageError")<{
  readonly message: string;
}> {}

export class CliReadError extends Data.TaggedError("CliReadError")<{
  readonly code: "ReadError";
  readonly message: string;
}> {}

export class CliJsonError extends Data.TaggedError("CliJsonError")<{
  readonly code: "InvalidJSON";
  readonly message: string;
}> {}

export class CliContractError extends Data.TaggedError("CliContractError")<{
  readonly code: "MissingContract" | "InvalidContract";
  readonly message: string;
}> {}

interface CliCommandArgs {
  readonly help: false;
  readonly command: CliCommand;
  readonly file: string;
  readonly context: string | undefined;
  readonly contract: string | undefined;
  readonly root: string | undefined;
  readonly extname: string;
}

type ParsedCli = { readonly help: true } | CliCommandArgs;

const parseArgs = Effect.fn("cli.parseArgs")(function* (argv: readonly string[]) {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { help: true } satisfies ParsedCli;
  }
  const [command, file, ...flags] = argv;
  const options = new Map<string, string>();
  let invalidUsage = !command || !isAllowedCommand(command) || !file || flags.length % 2 !== 0;
  if (!invalidUsage) {
    for (let i = 0; i < flags.length; i += 2) {
      const flag = flags[i];
      const value = flags[i + 1];
      if (
        flag === undefined ||
        value === undefined ||
        !allowedFlags.has(flag) ||
        options.has(flag)
      ) {
        invalidUsage = true;
        break;
      }
      options.set(flag, value);
    }
  }
  if (
    invalidUsage ||
    !command ||
    !isAllowedCommand(command) ||
    !file ||
    (options.has("--extname") && !options.has("--root")) ||
    (command === "parse" && options.has("--root"))
  ) {
    return yield* new CliUsageError({ message: usage });
  }
  return {
    help: false,
    command,
    file,
    context: options.get("--context"),
    contract: options.get("--contract"),
    root: options.get("--root"),
    extname: options.get("--extname") ?? "",
  } satisfies CliCommandArgs;
});

const readFileText = Effect.fn("cli.readFileText")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(name)
    .pipe(
      Effect.mapError((error) => new CliReadError({ code: "ReadError", message: String(error) })),
    );
});

const readStdin = Effect.fn("cli.readStdin")(function* () {
  return yield* Effect.tryPromise({
    try: async () => {
      let text = "";
      for await (const chunk of process.stdin) {
        text += String(chunk);
        if (text.length > MAX_STDIN_LENGTH) throw new Error("Source length limit exceeded");
      }
      return text;
    },
    catch: (error) => new CliReadError({ code: "ReadError", message: String(error) }),
  });
});

const parseJson = Effect.fn("cli.parseJson")(function* (text: string) {
  return yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => new CliJsonError({ code: "InvalidJSON", message: "Invalid JSON document" }),
  });
});

const resolveDocumentId = Effect.fn("cli.resolveDocumentId")(function* (
  name: string,
  root: string | undefined,
) {
  if (name === "-" || root === undefined) return name;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.realPath(name).pipe(
    Effect.catchAll(() =>
      Effect.try({
        try: () => path.resolve(name),
        catch: () =>
          new CliReadError({ code: "ReadError", message: `Cannot resolve path: ${name}` }),
      }),
    ),
  );
});

const platformLayer = Layer.merge(NodeFileSystem.layer, NodePath.layer);

const execute = Effect.fn("cli.execute")(function* (parsed: CliCommandArgs) {
  const { command, file, root, extname } = parsed;
  const serviceLayer =
    root !== undefined
      ? Layer.merge(Render.layer(), fileLoader(root, extname).pipe(Layer.provide(platformLayer)))
      : Liquid.layer;

  return yield* Effect.gen(function* () {
    const text = file === "-" ? yield* readStdin() : yield* readFileText(file);
    const id = yield* resolveDocumentId(file, root);
    const document = yield* Liquid.parse({ id, text });
    switch (command) {
      case "parse":
        return { exitCode: 0, output: document };
      case "analyze": {
        if (root !== undefined) {
          const result = yield* Liquid.analyzeProject(document);
          const exitCode = result.diagnostics.some((d) => d.severity === "error") ? 1 : 0;
          return { exitCode, output: result };
        }
        return { exitCode: 0, output: yield* Liquid.analyze(document) };
      }
      case "render": {
        const context = parsed.context
          ? yield* readFileText(parsed.context).pipe(Effect.flatMap(parseJson))
          : {};
        return { exitCode: 0, output: { output: yield* Liquid.render(document, context) } };
      }
      case "check": {
        if (!parsed.contract) {
          return yield* new CliContractError({
            code: "MissingContract",
            message: "check requires --contract",
          });
        }
        const contract = yield* readFileText(parsed.contract).pipe(Effect.flatMap(parseJson));
        if (!isType(contract)) {
          return yield* new CliContractError({
            code: "InvalidContract",
            message: "Expected a serialized effect-liquid/Type contract",
          });
        }
        const result =
          root !== undefined
            ? yield* Liquid.checkProject(document, contract)
            : yield* Liquid.check(document, contract);
        return { exitCode: result.passed ? 0 : 1, output: result };
      }
    }
  }).pipe(Effect.provide(serviceLayer));
});

const writeJsonError = (error: unknown) =>
  Effect.sync(() => {
    process.exitCode = 1;
    process.stdout.write(`${JSON.stringify({ error })}\n`);
  });

const main = Effect.fn("cli.main")(function* (argv: readonly string[]) {
  const parsed = yield* parseArgs(argv);
  if (parsed.help) {
    yield* Effect.sync(() => {
      process.stdout.write(`${usage}\n`);
    });
    return;
  }
  const { exitCode, output } = yield* execute(parsed);
  yield* Effect.sync(() => {
    if (exitCode !== 0) process.exitCode = exitCode;
    process.stdout.write(`${JSON.stringify(output)}\n`);
  });
});

const runnable = main(process.argv.slice(2)).pipe(
  Effect.catchTags({
    CliUsageError: (error) =>
      Effect.sync(() => {
        process.exitCode = 2;
        process.stderr.write(`${error.message}\n`);
      }),
    CliReadError: writeJsonError,
    CliJsonError: writeJsonError,
    CliContractError: writeJsonError,
  }),
  Effect.catchAll(writeJsonError),
  Effect.provide(platformLayer),
);

Effect.runPromise(runnable).catch((error) => {
  process.exitCode = 1;
  process.stderr.write(`${String(error)}\n`);
});
