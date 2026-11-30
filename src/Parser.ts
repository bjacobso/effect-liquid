import { Effect } from "effect";
import type { Document, Expression, Node, PartialBinding } from "./Ast.js";
import { ParseError } from "./Diagnostic.js";
import { Expressions } from "./ExpressionParser.js";
import {
  delimiterKeys,
  type ParseOptions as LexerParseOptions,
  lex,
  type Token,
  whitespaceKeys,
} from "./Lexer.js";
import { make, type Source, span } from "./Source.js";
import type { AnyTagRegistry } from "./Tag.js";

export interface ParseOptions extends LexerParseOptions {
  readonly tags?: AnyTagRegistry;
}

class Templates {
  pos = 0;
  constructor(
    readonly tokens: readonly Token[],
    readonly maxDepth: number,
    readonly budget: { remaining: number },
    readonly groupedExpressions = false,
    readonly tags?: AnyTagRegistry,
  ) {}
  tag() {
    const t = this.tokens[this.pos];
    return t?.kind === "tag" ? t.text.trim().split(/\s/)[0] : undefined;
  }
  *body(stops: readonly string[] = [], depth = 0): Generator<void, Node[]> {
    const nodes: Node[] = [];
    while (this.pos < this.tokens.length && !stops.includes(this.tag() ?? "")) {
      yield;
      const t = this.tokens[this.pos++]!;
      if (t.kind === "text") {
        nodes.push({ _tag: "Text", value: t.text, span: t.span });
        continue;
      }
      if (depth > this.maxDepth)
        throw new ParseError({ message: "Template nesting limit exceeded", span: t.span });
      const liquid = t.kind === "tag" ? /^\s*liquid(?=\s|$)/.exec(t.text) : null;
      if (liquid) {
        const lines: Token[] = [];
        let start = liquid[0].length;
        while (start < t.text.length) {
          yield;
          const newline = t.text.indexOf("\n", start);
          const end = newline < 0 ? t.text.length : newline;
          const text = t.text.slice(start, end);
          const at = span(t.span.sourceId, t.offset + start, t.offset + end);
          if (text.trim()) {
            if (--this.budget.remaining < 0)
              throw new ParseError({ message: "Token limit exceeded", span: at });
            lines.push({ kind: "tag", text, offset: t.offset + start, span: at });
          }
          start = end + 1;
        }
        const nested = yield* new Templates(
          lines,
          this.maxDepth,
          this.budget,
          this.groupedExpressions,
          this.tags,
        ).body([], depth + 1);
        for (const node of nested) nodes.push(node);
        continue;
      }
      if (t.kind === "tag" && t.text.trimStart().startsWith("#")) {
        if (/\n\s*[^#\s]/.test(t.text))
          throw new ParseError({
            message: "Every inline comment line must start with #",
            span: t.span,
          });
        continue;
      }
      if (t.kind === "tag" && t.text.trim() === "comment") {
        let commentDepth = 1;
        while (this.pos < this.tokens.length && commentDepth > 0) {
          const current = this.tokens[this.pos++]!;
          const trimmed = current.kind === "tag" ? current.text.trim() : "";
          const currentTag = trimmed ? trimmed.split(/\s/)[0] : undefined;
          if (trimmed === "raw") {
            while (this.pos < this.tokens.length && this.tag() !== "endraw") {
              this.pos++;
              yield;
            }
            if (this.pos === this.tokens.length)
              throw new ParseError({ message: "Unclosed raw", span: current.span });
            this.pos++;
          } else if (trimmed === "comment") commentDepth++;
          else if (currentTag === "endcomment") commentDepth--;
          yield;
        }
        if (commentDepth > 0) throw new ParseError({ message: "Unclosed comment", span: t.span });
        continue;
      }
      const e = new Expressions(t, this.maxDepth, this.groupedExpressions);
      if (t.kind === "output") {
        const expression = e.pipeline();
        e.done();
        nodes.push({ _tag: "Output", expression, span: t.span });
        continue;
      }
      const tag = e.name();
      const end = (name: string) => {
        const close = this.tokens[this.pos++];
        if (!close || close.text.trim() !== name) e.fail(`Expected ${name}`);
        return { ...t.span, end: close!.span.end };
      };
      if (tag === "increment" || tag === "decrement") {
        const start = e.words[e.pos]?.start ?? t.text.length;
        const name = e.name();
        e.done();
        nodes.push({
          _tag: "Counter",
          name,
          direction: tag === "increment" ? 1 : -1,
          nameSpan: e.position(start),
          span: t.span,
        });
      } else if (tag === "cycle") {
        const first = e.atom();
        const group = e.take(":") ? first : undefined;
        const values = group ? [e.atom()] : [first];
        while (e.take(",") && e.pos < e.words.length) values.push(e.atom());
        e.done();
        const key = values
          .map((value) => t.text.slice(value.span.start - t.offset, value.span.end - t.offset))
          .join(",");
        nodes.push({ _tag: "Cycle", ...(group ? { group } : {}), values, key, span: t.span });
      } else if (tag === "assign") {
        const name = e.bindingName();
        e.need("=");
        const expression = e.pipeline();
        e.done();
        nodes.push({ _tag: "Assign", name, expression, span: t.span });
      } else if (tag === "echo") {
        if (e.pos < e.words.length) {
          const expression = e.pipeline();
          e.done();
          nodes.push({ _tag: "Output", expression, span: t.span });
        }
      } else if (tag === "capture") {
        const name = e.words[e.pos]?.quoted ? e.words[e.pos++]!.text : e.name();
        e.done();
        const body = yield* this.body(["endcapture"], depth + 1);
        nodes.push({ _tag: "Capture", name, body, span: end("endcapture") });
      } else if (tag === "if" || tag === "unless") {
        let condition = e.condition();
        e.done();
        if (tag === "unless") condition = { _tag: "Not", value: condition, span: condition.span };
        const branches = [
          { condition, body: yield* this.body(["elsif", "else", `end${tag}`], depth + 1) },
        ];
        while (this.tag() === "elsif") {
          const b = new Expressions(
            this.tokens[this.pos++]!,
            this.maxDepth,
            this.groupedExpressions,
          );
          b.need("elsif");
          const condition = b.condition();
          b.done();
          branches.push({
            condition,
            body: yield* this.body(["elsif", "else", `end${tag}`], depth + 1),
          });
        }
        let otherwise: Node[] = [];
        if (this.tag() === "else") {
          const b = new Expressions(
            this.tokens[this.pos++]!,
            this.maxDepth,
            this.groupedExpressions,
          );
          b.need("else");
          b.done();
          otherwise = yield* this.body(["elsif", "else", `end${tag}`], depth + 1);
          if (tag === "unless") {
            while (this.tag() === "else" || this.tag() === "elsif") {
              this.pos++;
              yield* this.body(["elsif", "else", "endunless"], depth + 1);
            }
          } else {
            const unexpected = this.tag();
            if (unexpected === "else" || unexpected === "elsif")
              throw new ParseError({
                message: unexpected === "else" ? "Duplicated else" : "Unexpected elsif after else",
                span: this.tokens[this.pos]!.span,
              });
          }
        }
        nodes.push({ _tag: "If", branches, otherwise, span: end(`end${tag}`) });
      } else if (tag === "for" || tag === "tablerow") {
        const name = e.name();
        e.need("in");
        const collection = e.atom();
        let limit: Expression | undefined;
        let offset: Expression | undefined;
        let reversed = false;
        let offsetContinue = false;
        let cols: Expression | undefined;
        const modifierOrder: ("offset" | "limit" | "reversed")[] = [];
        while (e.pos < e.words.length) {
          if (e.take(",")) {
            if (e.pos === e.words.length || e.peek(",")) e.fail("Unsupported loop option");
            continue;
          }
          if (tag === "tablerow" && e.take("cols")) {
            e.need(":");
            cols = e.atom();
          } else if (tag === "for" && e.take("reversed")) {
            reversed = true;
            modifierOrder.push("reversed");
          } else if (e.take("limit")) {
            e.need(":");
            limit = e.atom();
            modifierOrder.push("limit");
          } else if (e.take("offset")) {
            e.need(":");
            offset = e.atom();
            modifierOrder.push("offset");
            if (
              offset._tag === "Lookup" &&
              offset.root === "continue" &&
              offset.segments.length === 0
            ) {
              if (tag === "tablerow") e.fail("offset:continue is only supported for for loops");
              offsetContinue = true;
              offset = undefined;
            } else offsetContinue = false;
          } else e.fail("Unsupported loop option");
        }
        if (tag === "tablerow") {
          const body = yield* this.body(["endtablerow"], depth + 1);
          nodes.push({
            _tag: "TableRow",
            name,
            loopName: `${name}-${t.text.slice(collection.span.start - t.offset, collection.span.end - t.offset)}`,
            collection,
            ...(limit ? { limit } : {}),
            ...(offset ? { offset } : {}),
            ...(cols ? { cols } : {}),
            body,
            span: end("endtablerow"),
          });
          continue;
        }
        const body = yield* this.body(["else", "endfor"], depth + 1);
        let otherwise: Node[] = [];
        if (this.tag() === "else") {
          const b = new Expressions(
            this.tokens[this.pos++]!,
            this.maxDepth,
            this.groupedExpressions,
          );
          b.need("else");
          b.done();
          otherwise = yield* this.body(["endfor"], depth + 1);
        }
        const collectionText = t.text.slice(
          collection.span.start - t.offset,
          collection.span.end - t.offset,
        );
        nodes.push({
          _tag: "For",
          key: JSON.stringify([name, collectionText]),
          loopName: `${name}-${collectionText}`,
          ...(offsetContinue ? { offsetContinue } : {}),
          name,
          collection,
          ...(limit ? { limit } : {}),
          ...(offset ? { offset } : {}),
          reversed,
          ...(modifierOrder.length ? { modifierOrder } : {}),
          body,
          otherwise,
          span: end("endfor"),
        });
      } else if (tag === "case") {
        const expression = e.atom();
        e.done();
        const leading = yield* this.body(["when", "else", "endcase"], depth + 1);
        if (leading.some((n) => n._tag !== "Text" || n.value.trim()))
          e.fail("Only whitespace is allowed before when");
        const branches: { values: Expression[]; body: Node[] }[] = [];
        while (this.tag() === "when") {
          const b = new Expressions(
            this.tokens[this.pos++]!,
            this.maxDepth,
            this.groupedExpressions,
          );
          b.need("when");
          const values = [b.atom()];
          while (b.take(",") || b.take("or")) values.push(b.atom());
          b.done();
          branches.push({
            values,
            body: yield* this.body(["when", "else", "endcase"], depth + 1),
          });
        }
        let otherwise: Node[] = [];
        if (this.tag() === "else") {
          const b = new Expressions(
            this.tokens[this.pos++]!,
            this.maxDepth,
            this.groupedExpressions,
          );
          b.need("else");
          b.done();
          otherwise = yield* this.body(["else", "when", "endcase"], depth + 1);
          let elseCount = 1;
          while (this.tag() === "else" || this.tag() === "when") {
            const tag = this.tag();
            this.pos++;
            if (tag === "else") elseCount++;
            const body = yield* this.body(["else", "when", "endcase"], depth + 1);
            if (tag === "when" && elseCount === 1) otherwise.push(...body);
          }
        }
        nodes.push({ _tag: "Case", expression, branches, otherwise, span: end("endcase") });
      } else if (tag === "break" || tag === "continue") {
        e.done();
        nodes.push({ _tag: tag === "break" ? "Break" : "Continue", span: t.span });
      } else if (tag === "block") {
        const name = e.pos < e.words.length ? e.name() : "";
        e.done();
        const body = yield* this.body(["endblock"], depth + 1);
        nodes.push({ _tag: "Block", name, body, span: end("endblock") });
      } else if (tag === "layout") {
        const template = e.take("none") ? undefined : e.atom(false);
        const args: Record<string, Expression> = Object.create(null);
        while (e.pos < e.words.length) {
          e.take(",");
          const name = e.name();
          e.need(":");
          if (Object.hasOwn(args, name)) e.fail(`Duplicate layout argument: ${name}`);
          args[name] = e.atom();
        }
        e.done();
        const body = yield* this.body([], depth + 1);
        nodes.push({
          _tag: "Layout",
          ...(template ? { template } : {}),
          args,
          body,
          span: span(t.span.sourceId, t.span.start, body.at(-1)?.span.end ?? t.span.end),
        });
      } else if (tag === "render" || tag === "include") {
        const template = e.atom(false);
        const args: Record<string, Expression> = Object.create(null);
        let withBinding: PartialBinding | undefined;
        let forBinding: PartialBinding | undefined;
        while (e.pos < e.words.length) {
          e.take(",");
          const name = e.name();
          if ((name === "with" || name === "for") && !e.peek(":")) {
            let value: Expression;
            try {
              value = e.atom();
              if (
                tag === "include" &&
                name === "for" &&
                ((value._tag === "Lookup" &&
                  (value.root === "contains" ||
                    value.segments.some(
                      (segment) =>
                        segment._tag === "Literal" &&
                        typeof segment.value === "number" &&
                        t.text[segment.span.start - t.offset - 1] === ".",
                    ))) ||
                  (value._tag === "SelfLookup" &&
                    value.segments[0]?._tag === "Literal" &&
                    typeof value.segments[0].value !== "string"))
              )
                e.fail("Invalid include collection");
            } catch (error) {
              if (tag === "include" && name === "for" && error instanceof ParseError)
                e.fail("Expected ':'");
              throw error;
            }
            const alias = e.take("as") ? e.name() : undefined;
            const binding = { value, ...(alias ? { alias } : {}) };
            if (name === "with") {
              if (withBinding) e.fail("Duplicate with binding");
              withBinding = binding;
            } else {
              if (forBinding) e.fail("Duplicate for binding");
              forBinding = binding;
            }
          } else {
            e.need(":");
            if (Object.hasOwn(args, name)) e.fail(`Duplicate partial argument: ${name}`);
            args[name] = e.atom();
          }
        }
        e.done();
        nodes.push({
          _tag: "Partial",
          mode: tag,
          template,
          args,
          ...(withBinding ? { with: withBinding } : {}),
          ...(forBinding ? { for: forBinding } : {}),
          span: t.span,
        });
      } else if (tag === "raw" || tag === "comment") {
        e.fail(`Invalid ${tag} syntax`);
      } else {
        const custom = this.tags?.tags.get(tag);
        if (!custom) throw e.fail(`Unsupported tag '${tag}'`);
        const afterTag = e.words[0]!.end;
        const rawSlice = t.text.slice(afterTag);
        const leadingWs = rawSlice.length - rawSlice.trimStart().length;
        const rawArgs = rawSlice.trim();
        const argsStart = t.offset + afterTag + leadingWs;
        const argsSpan = span(t.span.sourceId, argsStart, argsStart + rawArgs.length);
        if (custom.kind === "inline") {
          nodes.push({
            _tag: "CustomTag",
            name: tag,
            kind: "inline",
            rawArgs,
            argsSpan,
            span: t.span,
          });
        } else {
          const endName = `end${tag}`;
          const body = yield* this.body([endName], depth + 1);
          nodes.push({
            _tag: "CustomTag",
            name: tag,
            kind: "block",
            rawArgs,
            argsSpan,
            body,
            span: end(endName),
          });
        }
      }
    }
    return nodes;
  }
}
export const parse = (
  input: string | Source,
  options: ParseOptions = {},
): Effect.Effect<Document, ParseError> =>
  Effect.gen(function* () {
    const { tags, ...lexOptions } = options;
    const source = typeof input === "string" ? make(input) : input;
    const tokens = yield* lex(source, lexOptions);
    const iterator = new Templates(
      tokens,
      Math.min(options.maxDepth ?? 128, 256),
      {
        remaining: (options.maxTokens ?? 100_000) - tokens.length,
      },
      options.groupedExpressions,
      tags,
    ).body();
    let result: IteratorResult<void, Node[]>;
    do {
      result = yield* Effect.try({
        try: () => {
          let next = iterator.next();
          for (let i = 1; i < 256 && !next.done; i++) next = iterator.next();
          return next;
        },
        catch: (error) => {
          if (error instanceof ParseError) return error;
          throw error;
        },
      });
      if (!result.done) yield* Effect.yieldNow();
    } while (!result.done);
    const body = result.value;
    return {
      _tag: "Document" as const,
      ...(options.parseLimit === undefined ? {} : { parseLimit: options.parseLimit }),
      source,
      body,
      ...(options.groupedExpressions ? { groupedExpressions: true } : {}),
      ...(delimiterKeys.some((key) => options[key] !== undefined)
        ? {
            delimiters: Object.fromEntries(
              delimiterKeys
                .filter((key) => options[key] !== undefined)
                .map((key) => [key, options[key]]),
            ),
          }
        : {}),
      ...(whitespaceKeys.some((key) => options[key] !== undefined)
        ? {
            whitespace: Object.fromEntries(
              whitespaceKeys
                .filter((key) => options[key] !== undefined)
                .map((key) => [key, options[key]]),
            ),
          }
        : {}),
    };
  }).pipe(Effect.withSpan("liquid.parse"));
