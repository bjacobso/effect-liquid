import { Effect } from "effect";
import { ParseError } from "./Diagnostic.js";
import { type Source, type Span, span } from "./Source.js";
export interface Token {
  readonly kind: "text" | "output" | "tag";
  readonly text: string;
  readonly offset: number;
  readonly span: Span;
}
export interface WhitespaceOptions {
  readonly trimTagLeft?: boolean;
  readonly trimTagRight?: boolean;
  readonly trimOutputLeft?: boolean;
  readonly trimOutputRight?: boolean;
  readonly greedy?: boolean;
}
export const whitespaceKeys = [
  "trimTagLeft",
  "trimTagRight",
  "trimOutputLeft",
  "trimOutputRight",
  "greedy",
] as const;
export interface DelimiterOptions {
  readonly tagDelimiterLeft?: string;
  readonly tagDelimiterRight?: string;
  readonly outputDelimiterLeft?: string;
  readonly outputDelimiterRight?: string;
}
export const delimiterKeys = [
  "tagDelimiterLeft",
  "tagDelimiterRight",
  "outputDelimiterLeft",
  "outputDelimiterRight",
] as const;
export interface ParseOptions extends WhitespaceOptions, DelimiterOptions {
  readonly groupedExpressions?: boolean;
  readonly maxSourceLength?: number;
  readonly maxTokens?: number;
  readonly maxDepth?: number;
}
export const lex = (
  source: Source,
  options: ParseOptions = {},
): Effect.Effect<readonly Token[], ParseError> =>
  Effect.gen(function* () {
    const text = source.text;
    const tagLeft = options.tagDelimiterLeft ?? "{%";
    const tagRight = options.tagDelimiterRight ?? "%}";
    const outputLeft = options.outputDelimiterLeft ?? "{{";
    const outputRight = options.outputDelimiterRight ?? "}}";
    if (
      [tagLeft, tagRight, outputLeft, outputRight].some((value) => !value || value.length > 32) ||
      tagLeft === outputLeft
    )
      return yield* Effect.fail(
        new ParseError({ message: "Invalid delimiters", span: span(source.id, 0, 0) }),
      );
    for (const [key, value] of Object.entries(options)) {
      if (["groupedExpressions", ...whitespaceKeys].includes(key) && typeof value === "boolean")
        continue;
      if (
        delimiterKeys.includes(key as (typeof delimiterKeys)[number]) &&
        typeof value === "string"
      )
        continue;
      if (
        !["maxSourceLength", "maxTokens", "maxDepth"].includes(key) ||
        !Number.isSafeInteger(value) ||
        value < 1
      )
        return yield* Effect.fail(
          new ParseError({ message: `Invalid parse limit: ${key}`, span: span(source.id, 0, 0) }),
        );
    }
    if (text.length > (options.maxSourceLength ?? 1_000_000))
      return yield* Effect.fail(
        new ParseError({
          message: "Source length limit exceeded",
          span: span(source.id, 0, text.length),
        }),
      );
    const trimLeft = (value: string) =>
      options.greedy === false ? value.replace(/[ \t\r]+$/, "") : value.trimEnd();
    const trimRight = (value: string) =>
      options.greedy === false ? value.replace(/^[ \t\r]*\n?/, "") : value.trimStart();
    const tokens: Token[] = [];
    let i = 0;
    let trimNext = false;
    let trimBarrier = false;
    let work = 0;
    const addText = (start: number, end: number) => {
      let value = text.slice(start, end);
      if (trimNext) value = trimRight(value);
      trimNext = false;
      if (value) {
        tokens.push({
          kind: "text",
          text: value,
          offset: start,
          span: span(source.id, start, end),
        });
        trimBarrier = false;
      }
    };
    while (i < text.length) {
      if (++work % 128 === 0) yield* Effect.yieldNow();
      if (tokens.length >= (options.maxTokens ?? 100_000))
        return yield* Effect.fail(
          new ParseError({ message: "Token limit exceeded", span: span(source.id, i, i) }),
        );
      const start = i;
      while (i < text.length && !text.startsWith(tagLeft, i) && !text.startsWith(outputLeft, i)) {
        i++;
        if (i % 8192 === 0) yield* Effect.yieldNow();
      }
      addText(start, i);
      if (i === text.length) break;
      const open = i;
      const kind = text.startsWith(outputLeft, i) ? "output" : "tag";
      const close = kind === "output" ? outputRight : tagRight;
      i += kind === "output" ? outputLeft.length : tagLeft.length;
      const markedLeft = text[i] === "-";
      if (
        !trimBarrier &&
        (markedLeft || (kind === "tag" ? options.trimTagLeft : options.trimOutputLeft))
      ) {
        const last = tokens[tokens.length - 1];
        if (last?.kind === "text")
          tokens[tokens.length - 1] = { ...last, text: trimLeft(last.text) };
      }
      if (markedLeft) i++;
      const offset = i;
      const lineSyntax = kind === "tag" && /^\s*(?:liquid\b|#)/.test(text.slice(offset));
      let quote = "";
      while (i < text.length) {
        if (i % 8192 === 0) yield* Effect.yieldNow();
        if (lineSyntax && text.startsWith(close, i)) break;
        if (lineSyntax) {
          i++;
          continue;
        }
        if (quote) {
          if (text[i] === "\\") i++;
          else if (text[i] === quote) quote = "";
        } else if (text[i] === '"' || text[i] === "'") quote = text[i]!;
        else if (text.startsWith(close, i)) break;
        i++;
      }
      if (i >= text.length)
        return yield* Effect.fail(
          new ParseError({ message: `Unclosed ${kind}`, span: span(source.id, open, text.length) }),
        );
      const trim = text[i - 1] === "-";
      const content = text.slice(offset, trim ? i - 1 : i);
      i += close.length;
      trimNext = trim || !!(kind === "tag" ? options.trimTagRight : options.trimOutputRight);
      const tag = content.trim();
      const isComment = tag === "comment" || /^comment\}/.test(tag);
      if (kind === "tag" && (tag === "raw" || isComment)) {
        const bodyStart = i;
        const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const openPattern = escapeRegex(tagLeft);
        const closePattern = escapeRegex(tagRight);
        if (isComment) {
          const endCommentPattern = new RegExp(
            `^${openPattern}(-)?\\s*endcomment(?:\\}(?:(?!-?${closePattern})[\\s\\S])*?|\\b(?:(?!${openPattern}|-?${closePattern})[\\s\\S])*?)(-)?${closePattern}`,
          );
          const rawOpenPattern = new RegExp(`^${openPattern}-?\\s*raw\\s*-?${closePattern}`);
          const rawEndPattern = new RegExp(
            `${openPattern}(-)?\\s*endraw\\s*(-)?${closePattern}`,
            "g",
          );
          let matched = false;
          let closeTrim = false;
          while (i < text.length) {
            if (i % 8192 === 0) yield* Effect.yieldNow();
            if (text.startsWith(tagLeft, i)) {
              const slice = text.slice(i);
              const endMatch = endCommentPattern.exec(slice);
              if (endMatch) {
                closeTrim = !!endMatch[2];
                i += endMatch[0].length;
                matched = true;
                break;
              }
              const rawOpenMatch = rawOpenPattern.exec(slice);
              if (rawOpenMatch) {
                const rawStart = i;
                rawEndPattern.lastIndex = i + rawOpenMatch[0].length;
                const rawEndMatch = rawEndPattern.exec(text);
                if (!rawEndMatch)
                  return yield* Effect.fail(
                    new ParseError({
                      message: "Unclosed raw",
                      span: span(source.id, rawStart, text.length),
                    }),
                  );
                i = rawEndMatch.index + rawEndMatch[0].length;
                continue;
              }
              i += tagLeft.length;
              continue;
            }
            if (text.startsWith(outputLeft, i)) {
              const outputStart = i;
              const endOut = text.indexOf(outputRight, i + outputLeft.length);
              if (endOut < 0)
                return yield* Effect.fail(
                  new ParseError({
                    message: "Unclosed output",
                    span: span(source.id, outputStart, text.length),
                  }),
                );
              i = endOut + outputRight.length;
              continue;
            }
            i++;
          }
          if (!matched)
            return yield* Effect.fail(
              new ParseError({ message: "Unclosed comment", span: span(source.id, open, i) }),
            );
          trimNext = closeTrim || !!options.trimTagRight;
          trimBarrier = true;
        } else {
          const endPattern = new RegExp(`${openPattern}(-)?\\s*endraw\\s*(-)?${closePattern}`, "g");
          endPattern.lastIndex = i;
          const match = endPattern.exec(text);
          if (!match)
            return yield* Effect.fail(
              new ParseError({ message: "Unclosed raw", span: span(source.id, open, i) }),
            );
          trimNext = trim;
          addText(bodyStart, match.index);
          if (match[1]) {
            const last = tokens[tokens.length - 1];
            if (last?.kind === "text")
              tokens[tokens.length - 1] = { ...last, text: trimLeft(last.text) };
          }
          trimNext = !!match[2] || !!options.trimTagRight;
          i = match.index + match[0].length;
          trimBarrier = true;
        }
      } else tokens.push({ kind, text: content, offset, span: span(source.id, open, i) });
    }
    return tokens;
  });
