import { Effect, Layer } from "effect";
import { Digest, Mac, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { BuiltinFilterError } from "./Diagnostic.js";
import type { NativeFilter } from "./Filter.js";
import { stringify } from "./Value.js";

const encoder = /*#__PURE__*/ new TextEncoder();
const macLayer = /*#__PURE__*/ Mac.layerWebCrypto.pipe(
  /*#__PURE__*/ Layer.provide(SecureRandom.layerWebCrypto),
);

const digest = (text: string) =>
  Effect.gen(function* () {
    const svc = yield* Digest.Digest;
    return yield* svc.digestHex(Digest.sha256, encoder.encode(text));
  }).pipe(
    Effect.provide(Digest.layerWebCrypto),
    Effect.catchDefect((cause) => Effect.fail(new BuiltinFilterError({ message: String(cause) }))),
  );

const hmac = (text: string, key: string) =>
  Effect.gen(function* () {
    const svc = yield* Mac.Mac;
    // HMAC pads an empty key with zero bytes. Web Crypto rejects zero-length raw keys.
    const keyBytes = key ? encoder.encode(key) : new Uint8Array(64);
    const macKey = yield* Mac.key(Mac.hmacSha256, keyBytes);
    const signature = yield* svc.sign(macKey, encoder.encode(text));
    return Hex.encode(signature);
  }).pipe(
    Effect.provide(macLayer),
    Effect.mapError((cause) => new BuiltinFilterError({ message: String(cause) })),
    Effect.catchDefect((cause) => Effect.fail(new BuiltinFilterError({ message: String(cause) }))),
  );

export const filters: readonly (readonly [string, NativeFilter<BuiltinFilterError>])[] = [
  [
    "sha256",
    {
      signature: {
        input: "any",
        output: "string",
        minArgs: 0,
        maxArgs: 0,
        coercion: { input: "string" },
      },
      run: (value) => digest(stringify(value)),
    },
  ],
  [
    "hmac_sha256",
    {
      signature: {
        input: "any",
        output: "string",
        minArgs: 0,
        maxArgs: 1,
        argument: "string",
        positionalArguments: ["string"],
        coercion: { input: "string", arguments: ["string"] },
      },
      run: (value, args) => hmac(stringify(value), stringify(args[0])),
    },
  ],
];
