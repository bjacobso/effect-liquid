import { Layer } from "effect";
import { layer as renderLayer } from "./Render.js";
import { memory } from "./TemplateLoader.js";

export { analyze } from "./Analyze.js";
export { check } from "./Check.js";
export { checkProject } from "./CheckProject.js";
export { parse } from "./Parser.js";
export { analyzeProject } from "./Project.js";
export { render, renderStream } from "./Render.js";
export {
  type ReadableStreamOptions,
  toByteReadableStream,
  toByteReadableStreamEffect,
  toReadableStream,
  toReadableStreamEffect,
} from "./StreamAdapter.js";
export * as Tag from "./Tag.js";
export {
  makeCache,
  type TemplateCache,
  type TemplateCacheOptions,
  type TemplateCacheStats,
} from "./TemplateLoader.js";
export { liquid } from "./TypedLiquid.js";
export const layer = Layer.merge(renderLayer(), memory());
