import { Readable } from "node:stream";
import { FileSystem, Path } from "@effect/platform";
import { Effect, Function as Fn, Layer, Runtime, type Stream } from "effect";
import { LoadError } from "./Diagnostic.js";
import { isStream, makePullDriver } from "./PullDriver.js";
import { TemplateLoader } from "./TemplateLoader.js";

export interface NodeReadableOptions<R = never> {
  readonly runtime?: Runtime.Runtime<R>;
  /**
   * Output encoding for the Node `Readable` stream. Defaults to `"utf8"`.
   * Pass `null` to receive raw UTF-8 `Buffer` chunks.
   */
  readonly encoding?: BufferEncoding | null;
  /**
   * Internal buffer highWaterMark in bytes. Defaults to `16384`.
   */
  readonly highWaterMark?: number;
}

function createNodeReadable<E, R>(
  stream: Stream.Stream<string, E, R>,
  runtime: Runtime.Runtime<R>,
  options?: { readonly encoding?: BufferEncoding | null; readonly highWaterMark?: number },
): Readable {
  const driver = makePullDriver(stream, runtime);
  let reading = false;
  let destroyed = false;

  const encoding = options?.encoding === undefined ? "utf8" : options.encoding;
  const readable = new Readable({
    ...(encoding !== null ? { encoding } : {}),
    highWaterMark: options?.highWaterMark ?? 16_384,
    read() {
      if (reading || destroyed) return;
      reading = true;
      void driver.next().then((step) => {
        reading = false;
        if (destroyed) return;
        switch (step._tag) {
          case "Chunk":
            readable.push(step.value);
            return;
          case "End":
            readable.push(null);
            return;
          case "Error": {
            const err = step.error;
            readable.destroy(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          case "Closed":
            return;
        }
      });
    },
    destroy(err, callback) {
      destroyed = true;
      void driver.cancel().finally(() => {
        callback(err);
      });
    },
  });

  return readable;
}

/**
 * Convert an Effect string `Stream` into a pull-driven Node `Readable` stream.
 * Propagates backpressure and `stream.destroy()` back to Effect fiber interruption.
 */
export const toNodeReadable: {
  <E>(stream: Stream.Stream<string, E, never>, options?: NodeReadableOptions<never>): Readable;
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options: NodeReadableOptions<R> & { readonly runtime: Runtime.Runtime<R> },
  ): Readable;
  <R>(
    options: NodeReadableOptions<R> & { readonly runtime: Runtime.Runtime<R> },
  ): <E>(stream: Stream.Stream<string, E, R>) => Readable;
  (options?: NodeReadableOptions<never>): <E>(stream: Stream.Stream<string, E, never>) => Readable;
} = /*#__PURE__*/ Fn.dual(
  (args) => isStream(args[0]),
  <E, R = never>(
    stream: Stream.Stream<string, E, R>,
    options?: NodeReadableOptions<never> | NodeReadableOptions<R>,
  ): Readable => {
    const runtime = (options?.runtime ?? Runtime.defaultRuntime) as Runtime.Runtime<R>;
    return createNodeReadable(stream, runtime, options);
  },
);

/**
 * Capture the current Effect `Runtime<R>` and return a pull-driven Node `Readable` stream.
 */
export const toNodeReadableEffect: {
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options?: { readonly encoding?: BufferEncoding | null; readonly highWaterMark?: number },
  ): Effect.Effect<Readable, never, R>;
  (options?: {
    readonly encoding?: BufferEncoding | null;
    readonly highWaterMark?: number;
  }): <E, R>(stream: Stream.Stream<string, E, R>) => Effect.Effect<Readable, never, R>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isStream(args[0]),
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options?: { readonly encoding?: BufferEncoding | null; readonly highWaterMark?: number },
  ): Effect.Effect<Readable, never, R> =>
    Effect.map(Effect.runtime<R>(), (runtime) => createNodeReadable(stream, runtime, options)),
);

/** Requires platform FileSystem and Path layers; no Node imports enter the core. */
export const fileLoader = (root: string, extension = "") =>
  Layer.effect(
    TemplateLoader,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const canonicalRoot = yield* fs
        .realPath(root)
        .pipe(
          Effect.mapError(
            () => new LoadError({ name: root, message: "Cannot resolve template root" }),
          ),
        );
      return {
        load: (name: string, referrer: string) =>
          Effect.gen(function* () {
            const base = referrer.startsWith(canonicalRoot + path.sep)
              ? path.dirname(referrer)
              : canonicalRoot;
            const candidate = path.resolve(base, path.extname(name) ? name : name + extension);
            const resolved = yield* fs
              .realPath(candidate)
              .pipe(
                Effect.mapError(() => new LoadError({ name, message: "Cannot resolve template" })),
              );
            const relative = path.relative(canonicalRoot, resolved);
            if (
              relative === ".." ||
              relative.startsWith(`..${path.sep}`) ||
              path.isAbsolute(relative)
            )
              return yield* Effect.fail(
                new LoadError({ name, message: "Template is outside configured root" }),
              );
            const text = yield* fs
              .readFileString(resolved)
              .pipe(
                Effect.mapError(() => new LoadError({ name, message: "Cannot read template" })),
              );
            return { id: resolved, text, revision: text };
          }),
      };
    }),
  );
