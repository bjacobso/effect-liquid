---
"effect-liquid": patch
---

Add `/*#__PURE__*/` tree-shaking annotations across barrel and helper modules so unused static analysis and runtime code tree-shakes out, and move `@effect/platform` and `@effect/platform-node` to optional `peerDependencies`.
