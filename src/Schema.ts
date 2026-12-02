import { Effect, Schema as S, SchemaAST } from "effect";
import * as T from "./Type.js";
export interface Projection {
  readonly type: T.Type;
  readonly coverage: "complete" | "partial";
  readonly reasons: readonly string[];
}
/** Projects decoded shapes. Refinement predicates and transformation functions are never run. */
export const fromSchema = <Schema extends S.Top>(schema: Schema): Effect.Effect<Projection> =>
  Effect.sync(() => {
    const reasons = new Set<string>();
    const visiting = new Set<SchemaAST.AST>();
    const unknown = (reason: string): T.Type => {
      reasons.add(reason);
      return T.unknown;
    };
    const visit = (ast: SchemaAST.AST, depth: number): T.Type => {
      if (depth > 64 || visiting.has(ast))
        return unknown("Recursive schema requires a bounded explicit contract");
      visiting.add(ast);
      let type: T.Type;
      switch (ast._tag) {
        case "String":
          type = T.string;
          break;
        case "Number":
          type = T.number;
          break;
        case "Boolean":
          type = T.boolean;
          break;
        case "Null":
          type = T.nil;
          break;
        case "Literal":
          type =
            typeof ast.literal === "bigint"
              ? unknown("BigInt is not a Liquid value")
              : T.literal(ast.literal);
          break;
        case "Undefined":
        case "Void":
          type = T.missing;
          break;
        case "Never":
          type = T.never;
          break;
        case "Union":
          type = T.union(...ast.types.map((t) => visit(t, depth + 1)));
          break;
        case "Arrays": {
          if (ast.elements.length === 0 && ast.rest.length === 1)
            type = T.array(visit(ast.rest[0]!, depth + 1));
          else if (ast.rest.length) type = unknown("Mixed variadic tuples are unsupported");
          else
            type = T.tuple(
              ...ast.elements.map((e) =>
                SchemaAST.isOptional(e) ? T.optional(visit(e, depth + 1)) : visit(e, depth + 1),
              ),
            );
          break;
        }
        case "Objects": {
          const fields: Record<string, T.Type> = Object.create(null);
          for (const p of ast.propertySignatures) {
            if (typeof p.name === "symbol") {
              unknown("Symbol keys are unsupported");
              continue;
            }
            const field = visit(p.type, depth + 1);
            fields[String(p.name)] = SchemaAST.isOptional(p.type) ? T.optional(field) : field;
          }
          const index = ast.indexSignatures.length
            ? T.union(...ast.indexSignatures.map((i) => visit(i.type, depth + 1)))
            : undefined;
          type = T.record(fields, index);
          break;
        }
        case "Suspend":
          type = visit(ast.thunk(), depth + 1);
          break;
        default:
          type = unknown(`Unsupported schema node: ${ast._tag}`);
      }
      visiting.delete(ast);
      return type;
    };
    const type = visit(SchemaAST.toType(schema.ast), 0);
    return {
      type,
      coverage: reasons.size ? ("partial" as const) : ("complete" as const),
      reasons: [...reasons],
    };
  });
export const decode = <Schema extends S.Top>(schema: Schema, input: unknown) =>
  S.decodeUnknownEffect(schema)(input);
