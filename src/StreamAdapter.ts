import { Effect, Function as Fn, Runtime, type Stream } from "effect";
import { isStream, makePullDriver } from "./PullDriver.js";

export interface ReadableStreamOptions<R = never> {
  readonly runtime?: Runtime.Runtime<R>;
  /**
   * Queuing strategy highWaterMark for the returned Web ReadableStream.
   * Defaults to `0` so upstream pulls happen strictly on consumer `read()`.
   */
  readonly highWaterMark?: number;
}

const textEncoder = /*#__PURE__*/ new TextEncoder();

function createWebStream<A, E, R>(
  stream: Stream.Stream<string, E, R>,
  runtime: Runtime.Runtime<R>,
  transform: (chunk: string) => A,
  highWaterMark: number,
): ReadableStream<A> {
  const driver = makePullDriver(stream, runtime);
  return new ReadableStream<A>(
    {
      async pull(controller) {
        const step = await driver.next();
        switch (step._tag) {
          case "Chunk":
            controller.enqueue(transform(step.value));
            return;
          case "End":
            controller.close();
            return;
          case "Error":
            controller.error(step.error);
            return;
          case "Closed":
            return;
        }
      },
      cancel() {
        return driver.cancel();
      },
    },
    { highWaterMark },
  );
}

/**
 * Convert an Effect string `Stream` into a pull-driven Web `ReadableStream<string>`.
 * Propagates `reader.cancel()` back to Effect fiber interruption and scope finalizers.
 */
export const toReadableStream: {
  <E>(
    stream: Stream.Stream<string, E, never>,
    options?: ReadableStreamOptions<never>,
  ): ReadableStream<string>;
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options: ReadableStreamOptions<R> & { readonly runtime: Runtime.Runtime<R> },
  ): ReadableStream<string>;
  <R>(
    options: ReadableStreamOptions<R> & { readonly runtime: Runtime.Runtime<R> },
  ): <E>(stream: Stream.Stream<string, E, R>) => ReadableStream<string>;
  (
    options?: ReadableStreamOptions<never>,
  ): <E>(stream: Stream.Stream<string, E, never>) => ReadableStream<string>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isStream(args[0]),
  <E, R = never>(
    stream: Stream.Stream<string, E, R>,
    options?: ReadableStreamOptions<never> | ReadableStreamOptions<R>,
  ): ReadableStream<string> => {
    const runtime = (options?.runtime ?? Runtime.defaultRuntime) as Runtime.Runtime<R>;
    return createWebStream(stream, runtime, (chunk) => chunk, options?.highWaterMark ?? 0);
  },
);

/**
 * Convert an Effect string `Stream` into a pull-driven UTF-8 Web `ReadableStream<Uint8Array>`.
 * Propagates `reader.cancel()` back to Effect fiber interruption and scope finalizers.
 */
export const toByteReadableStream: {
  <E>(
    stream: Stream.Stream<string, E, never>,
    options?: ReadableStreamOptions<never>,
  ): ReadableStream<Uint8Array>;
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options: ReadableStreamOptions<R> & { readonly runtime: Runtime.Runtime<R> },
  ): ReadableStream<Uint8Array>;
  <R>(
    options: ReadableStreamOptions<R> & { readonly runtime: Runtime.Runtime<R> },
  ): <E>(stream: Stream.Stream<string, E, R>) => ReadableStream<Uint8Array>;
  (
    options?: ReadableStreamOptions<never>,
  ): <E>(stream: Stream.Stream<string, E, never>) => ReadableStream<Uint8Array>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isStream(args[0]),
  <E, R = never>(
    stream: Stream.Stream<string, E, R>,
    options?: ReadableStreamOptions<never> | ReadableStreamOptions<R>,
  ): ReadableStream<Uint8Array> => {
    const runtime = (options?.runtime ?? Runtime.defaultRuntime) as Runtime.Runtime<R>;
    return createWebStream(
      stream,
      runtime,
      (chunk) => textEncoder.encode(chunk),
      options?.highWaterMark ?? 0,
    );
  },
);

/**
 * Capture the current Effect `Runtime<R>` and return a pull-driven Web `ReadableStream<string>`.
 */
export const toReadableStreamEffect: {
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options?: { readonly highWaterMark?: number },
  ): Effect.Effect<ReadableStream<string>, never, R>;
  (options?: {
    readonly highWaterMark?: number;
  }): <E, R>(
    stream: Stream.Stream<string, E, R>,
  ) => Effect.Effect<ReadableStream<string>, never, R>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isStream(args[0]),
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options?: { readonly highWaterMark?: number },
  ): Effect.Effect<ReadableStream<string>, never, R> =>
    Effect.map(Effect.runtime<R>(), (runtime) =>
      createWebStream(stream, runtime, (chunk) => chunk, options?.highWaterMark ?? 0),
    ),
);

/**
 * Capture the current Effect `Runtime<R>` and return a pull-driven UTF-8 Web `ReadableStream<Uint8Array>`.
 */
export const toByteReadableStreamEffect: {
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options?: { readonly highWaterMark?: number },
  ): Effect.Effect<ReadableStream<Uint8Array>, never, R>;
  (options?: {
    readonly highWaterMark?: number;
  }): <E, R>(
    stream: Stream.Stream<string, E, R>,
  ) => Effect.Effect<ReadableStream<Uint8Array>, never, R>;
} = /*#__PURE__*/ Fn.dual(
  (args) => isStream(args[0]),
  <E, R>(
    stream: Stream.Stream<string, E, R>,
    options?: { readonly highWaterMark?: number },
  ): Effect.Effect<ReadableStream<Uint8Array>, never, R> =>
    Effect.map(Effect.runtime<R>(), (runtime) =>
      createWebStream(
        stream,
        runtime,
        (chunk) => textEncoder.encode(chunk),
        options?.highWaterMark ?? 0,
      ),
    ),
);
