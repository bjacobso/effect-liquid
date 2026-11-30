import { Readable } from "node:stream";
import { FileSystem, Path } from "@effect/platform";
import {
  Cause,
  Chunk,
  Effect,
  Exit,
  Fiber,
  FiberId,
  Layer,
  Option,
  Runtime,
  Scope,
  Stream,
} from "effect";
import { LoadError } from "./Diagnostic.js";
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
  let scope: Scope.CloseableScope | undefined;
  let pullEffect: Effect.Effect<Chunk.Chunk<string>, Option.Option<E>, R> | undefined;
  let activeFiber: Fiber.RuntimeFiber<unknown, unknown> | undefined;
  let pending: string[] = [];
  let pendingIndex = 0;
  let reading = false;
  let ended = false;
  let destroyed = false;

  const run = Runtime.runPromise(runtime);
  const fork = Runtime.runFork(runtime);

  const closeScope = (exit: Exit.Exit<unknown, unknown>): Promise<void> => {
    const currentScope = scope;
    scope = undefined;
    pullEffect = undefined;
    if (!currentScope) return Promise.resolve();
    return run(Scope.close(currentScope, exit)).then(
      () => undefined,
      () => undefined,
    );
  };

  const ensurePull = async (): Promise<
    Effect.Effect<Chunk.Chunk<string>, Option.Option<E>, R> | undefined
  > => {
    if (destroyed || ended) return undefined;
    if (pullEffect) return pullEffect;
    const nextScope = await run(Scope.make());
    if (destroyed || ended) {
      await run(Scope.close(nextScope, Exit.interrupt(FiberId.none))).catch(() => {});
      return undefined;
    }
    scope = nextScope;
    const initFiber = fork(Stream.toPull(stream).pipe(Scope.extend(nextScope)));
    activeFiber = initFiber;
    const exit = await run(Fiber.await(initFiber));
    if (activeFiber === initFiber) activeFiber = undefined;
    if (destroyed || ended) {
      await closeScope(Exit.interrupt(FiberId.none));
      return undefined;
    }
    if (Exit.isFailure(exit)) {
      await closeScope(exit);
      throw Cause.squash(exit.cause);
    }
    pullEffect = exit.value;
    return pullEffect;
  };

  const encoding = options?.encoding === undefined ? "utf8" : options.encoding;
  const readable = new Readable({
    ...(encoding !== null ? { encoding } : {}),
    highWaterMark: options?.highWaterMark ?? 16_384,
    read() {
      if (reading || destroyed || ended) return;
      reading = true;
      void (async () => {
        try {
          while (!destroyed && !ended) {
            if (pendingIndex < pending.length) {
              const next = pending[pendingIndex++]!;
              if (pendingIndex >= pending.length) {
                pending = [];
                pendingIndex = 0;
              }
              if (next.length === 0) continue;
              reading = false;
              readable.push(next);
              return;
            }
            const pull = await ensurePull();
            if (!pull || destroyed || ended) {
              reading = false;
              return;
            }
            const fiber = fork(pull);
            activeFiber = fiber;
            const exit = await run(Fiber.await(fiber));
            if (activeFiber === fiber) activeFiber = undefined;
            if (destroyed || ended) {
              await closeScope(Exit.interrupt(FiberId.none));
              reading = false;
              return;
            }
            if (Exit.isSuccess(exit)) {
              const items = Chunk.toReadonlyArray(exit.value);
              if (items.length === 0) continue;
              const first = items[0]!;
              if (items.length > 1) {
                pending = items.slice(1);
                pendingIndex = 0;
              }
              if (first.length === 0) continue;
              reading = false;
              readable.push(first);
              return;
            }
            const failureOption = Cause.failureOption(exit.cause);
            if (Option.isSome(failureOption)) {
              const maybeErr = failureOption.value;
              if (Option.isNone(maybeErr)) {
                ended = true;
                reading = false;
                await closeScope(Exit.void);
                readable.push(null);
                return;
              }
              ended = true;
              reading = false;
              await closeScope(exit);
              const err = maybeErr.value;
              readable.destroy(err instanceof Error ? err : new Error(String(err)));
              return;
            }
            ended = true;
            reading = false;
            await closeScope(exit);
            const defect = Cause.squash(exit.cause);
            readable.destroy(defect instanceof Error ? defect : new Error(String(defect)));
            return;
          }
          reading = false;
        } catch (err) {
          reading = false;
          if (!destroyed && !ended) {
            ended = true;
            await closeScope(Exit.fail(err));
            readable.destroy(err instanceof Error ? err : new Error(String(err)));
          }
        }
      })();
    },
    destroy(err, callback) {
      destroyed = true;
      ended = true;
      pending = [];
      pendingIndex = 0;
      const fiber = activeFiber;
      activeFiber = undefined;
      void (async () => {
        if (fiber) {
          await run(Fiber.interrupt(fiber)).catch(() => {});
        }
        await closeScope(Exit.interrupt(FiberId.none));
      })().finally(() => {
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
export function toNodeReadable<E>(
  stream: Stream.Stream<string, E, never>,
  options?: NodeReadableOptions<never>,
): Readable;
export function toNodeReadable<E, R>(
  stream: Stream.Stream<string, E, R>,
  options: NodeReadableOptions<R> & { readonly runtime: Runtime.Runtime<R> },
): Readable;
export function toNodeReadable<E, R = never>(
  stream: Stream.Stream<string, E, R>,
  options?: NodeReadableOptions<never> | NodeReadableOptions<R>,
): Readable {
  const runtime = (options?.runtime ?? Runtime.defaultRuntime) as Runtime.Runtime<R>;
  return createNodeReadable(stream, runtime, options);
}

/**
 * Capture the current Effect `Runtime<R>` and return a pull-driven Node `Readable` stream.
 */
export function toNodeReadableEffect<E, R>(
  stream: Stream.Stream<string, E, R>,
  options?: { readonly encoding?: BufferEncoding | null; readonly highWaterMark?: number },
): Effect.Effect<Readable, never, R> {
  return Effect.map(Effect.runtime<R>(), (runtime) => createNodeReadable(stream, runtime, options));
}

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
