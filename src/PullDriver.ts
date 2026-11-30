import {
  Cause,
  Chunk,
  type Effect,
  Exit,
  Fiber,
  FiberId,
  Option,
  Runtime,
  Scope,
  Stream,
} from "effect";

export const isStream = (value: unknown): boolean =>
  typeof value === "object" && value !== null && Stream.StreamTypeId in value;

export type PullStep =
  | { readonly _tag: "Chunk"; readonly value: string }
  | { readonly _tag: "End" }
  | { readonly _tag: "Error"; readonly error: unknown }
  | { readonly _tag: "Closed" };

export interface PullDriver {
  readonly next: () => Promise<PullStep>;
  readonly cancel: () => Promise<void>;
}

/**
 * Browser-safe pull-stream state machine shared by Web ReadableStream and Node Readable adapters.
 * Handles lazy scope acquisition, pending chunk buffering, empty-chunk skipping, typed error/defect
 * propagation, and fiber interruption on cancel/destroy.
 */
export function makePullDriver<E, R>(
  stream: Stream.Stream<string, E, R>,
  runtime: Runtime.Runtime<R>,
): PullDriver {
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

  return {
    async next(): Promise<PullStep> {
      try {
        while (!cancelled && !closed) {
          if (pendingIndex < pending.length) {
            const value = pending[pendingIndex++]!;
            if (pendingIndex >= pending.length) {
              pending = [];
              pendingIndex = 0;
            }
            if (value.length === 0) continue;
            return { _tag: "Chunk", value };
          }
          const pull = await ensurePull();
          if (!pull || cancelled || closed) return { _tag: "Closed" };
          const fiber = fork(pull);
          activeFiber = fiber;
          const exit = await run(Fiber.await(fiber));
          if (activeFiber === fiber) activeFiber = undefined;
          if (cancelled || closed) {
            await closeScope(Exit.interrupt(FiberId.none));
            return { _tag: "Closed" };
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
            return { _tag: "Chunk", value: first };
          }
          const failureOption = Cause.failureOption(exit.cause);
          if (Option.isSome(failureOption)) {
            const maybeErr = failureOption.value;
            if (Option.isNone(maybeErr)) {
              closed = true;
              await closeScope(Exit.void);
              return { _tag: "End" };
            }
            closed = true;
            await closeScope(exit);
            return { _tag: "Error", error: maybeErr.value };
          }
          closed = true;
          await closeScope(exit);
          return { _tag: "Error", error: Cause.squash(exit.cause) };
        }
        return { _tag: "Closed" };
      } catch (error) {
        if (!cancelled && !closed) {
          closed = true;
          await closeScope(Exit.fail(error));
          return { _tag: "Error", error };
        }
        return { _tag: "Closed" };
      }
    },
    async cancel(): Promise<void> {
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
  };
}
