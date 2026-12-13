---
'octane': patch
---

Ship the rule metadata `octane doctor` reads, so a project's doctor always matches the `octane` it has installed.

- New `octane/compiler/diagnostics` subpath. It exports `strongDiagnostics` and `compilerDiagnostics`: every Strong code and every other compiler or CLI diagnostic, each with its section, severity, category (Security, Bugs, Performance, Accessibility, or Maintainability), what it detects, its replacement, and its docs URL. Strong entries also say whether doctor reports them as advisory in modules that have not opted in. The subpath loads no compiler code.
- The non-Strong compiler diagnostics are now documented, one anchor per code, on a new Compiler diagnostics page at https://octanejs.dev/docs/compiler-diagnostics.
- `octane/compiler/typescript` gains `findDeprecatedUses({ root, files, base })`. Through the project's TypeScript 5.9 or 6 checker, it reports each use of an API that `octane` or an `@octanejs/*` package marks `@deprecated`, quoting the tag's text as the replacement. Uses include property accesses, JSX attributes, object literal keys, and destructured properties. `base` maps files to earlier contents, which are scanned too on the same program and returned as `base`. It returns `typescript-unsupported` on TypeScript 7 and `typescript-missing` when no TypeScript resolves.
