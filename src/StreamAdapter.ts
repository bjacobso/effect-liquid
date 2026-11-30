import { Cause, Chunk, Effect, Exit, Fiber, FiberId, Option, Runtime, Scope, Stream } from "effect";

export interface ReadableStreamOptions<R = never> {
  readonly runtime?: Runtime.Runtime<R>;
  /**
   * Queuing strategy highWaterMark for the returned Web ReadableStream.
   * Defaults to `0` so upstream pulls happen strictly on consumer `read()`.
   */
  readonly highWaterMark?: number;
}

const textEncoder = new TextEncoder();

function createWebStream<A, E, R>(
  stream: Stream.Stream<string, E, R>,
  runtime: Runtime.Runtime<R>,
  transform: (chunk: string) => A,
  highWaterMark: number,
): ReadableStream<A> {
  let scope: Scope.CloseableScope | undefined;
  let pullEffect: Effect.Effect<Chunk.Chunk<string>, Option.Option<E>, R> | undefined;
  let activeFiber: Fiber.RuntimeFiber<unknown, unknown> | undefined;
  let pending: string[] = [];
  let pendingIndex = 0;
  let closed = false;
  let cancelled = false;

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
    if (cancelled || closed) return undefined;
    if (pullEffect) return pullEffect;
    const nextScope = await run(Scope.make());
    if (cancelled || closed) {
      await run(Scope.close(nextScope, Exit.interrupt(FiberId.none))).catch(() => {});
      return undefined;
    }
    scope = nextScope;
    const initFiber = fork(Stream.toPull(stream).pipe(Scope.extend(nextScope)));
    activeFiber = initFiber;
    const exit = await run(Fiber.await(initFiber));
    if (activeFiber === initFiber) activeFiber = undefined;
    if (cancelled || closed) {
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

  return new ReadableStream<A>(
    {
      async pull(controller) {
        try {
          if (cancelled || closed) return;
          if (pendingIndex < pending.length) {
            const next = pending[pendingIndex++]!;
            if (pendingIndex >= pending.length) {
              pending = [];
              pendingIndex = 0;
            }
            controller.enqueue(transform(next));
            return;
          }
          const pull = await ensurePull();
          if (!pull || cancelled || closed) return;
          while (!cancelled && !closed) {
            const fiber = fork(pull);
            activeFiber = fiber;
            const exit = await run(Fiber.await(fiber));
            if (activeFiber === fiber) activeFiber = undefined;
            if (cancelled || closed) {
              await closeScope(Exit.interrupt(FiberId.none));
              return;
            }
            if (Exit.isSuccess(exit)) {
              const items = Chunk.toReadonlyArray(exit.value);
              if (items.length === 0) continue;
              if (items.length > 1) {
                pending = items.slice(1);
                pendingIndex = 0;
              }
              controller.enqueue(transform(items[0]!));
              return;
            }
            const failureOption = Cause.failureOption(exit.cause);
            if (Option.isSome(failureOption)) {
              const maybeErr = failureOption.value;
              if (Option.isNone(maybeErr)) {
                closed = true;
                await closeScope(Exit.void);
                controller.close();
                return;
              }
              closed = true;
              await closeScope(exit);
              controller.error(maybeErr.value);
              return;
            }
            closed = true;
            await closeScope(exit);
            controller.error(Cause.squash(exit.cause));
            return;
          }
        } catch (err) {
          if (!cancelled && !closed) {
            closed = true;
            await closeScope(Exit.fail(err));
            controller.error(err);
          }
        }
      },
      async cancel() {
        cancelled = true;
        closed = true;
        pending = [];
        pendingIndex = 0;
        const fiber = activeFiber;
        activeFiber = undefined;
        if (fiber) {
          await run(Fiber.interrupt(fiber)).catch(() => {});
        }
        await closeScope(Exit.interrupt(FiberId.none));
      },
    },
    { highWaterMark },
  );
}

/**
 * Convert an Effect string `Stream` into a pull-driven Web `ReadableStream<string>`.
 * Propagates `reader.cancel()` back to Effect fiber interruption and scope finalizers.
 */
export function toReadableStream<E>(
  stream: Stream.Stream<string, E, never>,
  options?: ReadableStreamOptions<never>,
): ReadableStream<string>;
export function toReadableStream<E, R>(
  stream: Stream.Stream<string, E, R>,
  options: ReadableStreamOptions<R> & { readonly runtime: Runtime.Runtime<R> },
): ReadableStream<string>;
export function toReadableStream<E, R = never>(
  stream: Stream.Stream<string, E, R>,
  options?: ReadableStreamOptions<never> | ReadableStreamOptions<R>,
): ReadableStream<string> {
  const runtime = (options?.runtime ?? Runtime.defaultRuntime) as Runtime.Runtime<R>;
  return createWebStream(stream, runtime, (chunk) => chunk, options?.highWaterMark ?? 0);
}

/**
 * Convert an Effect string `Stream` into a pull-driven UTF-8 Web `ReadableStream<Uint8Array>`.
 * Propagates `reader.cancel()` back to Effect fiber interruption and scope finalizers.
 */
export function toByteReadableStream<E>(
  stream: Stream.Stream<string, E, never>,
  options?: ReadableStreamOptions<never>,
): ReadableStream<Uint8Array>;
export function toByteReadableStream<E, R>(
  stream: Stream.Stream<string, E, R>,
  options: ReadableStreamOptions<R> & { readonly runtime: Runtime.Runtime<R> },
): ReadableStream<Uint8Array>;
export function toByteReadableStream<E, R = never>(
  stream: Stream.Stream<string, E, R>,
  options?: ReadableStreamOptions<never> | ReadableStreamOptions<R>,
): ReadableStream<Uint8Array> {
  const runtime = (options?.runtime ?? Runtime.defaultRuntime) as Runtime.Runtime<R>;
  return createWebStream(
    stream,
    runtime,
    (chunk) => textEncoder.encode(chunk),
    options?.highWaterMark ?? 0,
  );
}

/**
 * Capture the current Effect `Runtime<R>` and return a pull-driven Web `ReadableStream<string>`.
 */
export function toReadableStreamEffect<E, R>(
  stream: Stream.Stream<string, E, R>,
  options?: { readonly highWaterMark?: number },
): Effect.Effect<ReadableStream<string>, never, R> {
  return Effect.map(Effect.runtime<R>(), (runtime) =>
    createWebStream(stream, runtime, (chunk) => chunk, options?.highWaterMark ?? 0),
  );
}

/**
 * Capture the current Effect `Runtime<R>` and return a pull-driven UTF-8 Web `ReadableStream<Uint8Array>`.
 */
export function toByteReadableStreamEffect<E, R>(
  stream: Stream.Stream<string, E, R>,
  options?: { readonly highWaterMark?: number },
): Effect.Effect<ReadableStream<Uint8Array>, never, R> {
  return Effect.map(Effect.runtime<R>(), (runtime) =>
    createWebStream(
      stream,
      runtime,
      (chunk) => textEncoder.encode(chunk),
      options?.highWaterMark ?? 0,
    ),
  );
}
