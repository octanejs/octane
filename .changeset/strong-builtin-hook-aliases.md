---
"octane": patch
"@octanejs/cli": patch
---

Strong mode now checks Octane's built-in hooks when a module reaches them through another module that only re-exports or renames them, such as `export { useLayoutEffect as useIsoLayoutEffect } from 'octane'`, `export const useX = React.useLayoutEffect`, or an SSR guard whose server branch is a function that does nothing. A call through such an import reports exactly what a direct call reports. Hooks with bodies of their own stay trusted.

- The bundler compiler follows each `use*` import of a Strong module through re-exports, `export *`, and module `const` aliases, in the same package or another one, and passes what it proves to the compiler as `builtinHookImports`. Vite, Rspack, and Rsbuild builds get the checks without configuration, and every module the walk reads is watched.
- `octane analyze` passes the same facts, so `--strong-preview` and Strong runs report these findings too.
- `compile`, `collectDiagnostics`, `slotHooks`, and `compileToVolarMappings` accept `builtinHookImports` directly. A single module compiled without it, or an import that goes through a bundler alias, is still trusted.
- Only Strong diagnostics read these facts, so compiled output does not change.
