---
'octane': minor
---

Update the TSRX toolchain to `@tsrx/core` 0.13.0.

The editor, the browser compiler and the Vite plugin's preflight parse `.tsrx` with `@tsrx/core`, so they now report the syntax its 0.7–0.13 releases reject: a JSX name written with a Unicode escape (TS17021, as in TypeScript), a `-` after a `.` in a JSX member name, a `<` that can't start a tag or a `/>` that starts text right after a directive's block, and the scoped-CSS selectors that browsers drop or that `:global(...)` cannot scope (TSRX3011, TSRX3013). Each release's changelog gives the migration. The Node compiler still parses with `@tsrx/oxc` 0.24.0 first, and its output is unchanged.

The editor keeps typing a directive arm's early exit (`return;`, `return null;`, or a `continue;` no inner loop owns) inside an `if` or a loop in an `@switch` case, an `@empty` arm, or a loop in an `@try` body as the exit it compiles to. `@tsrx/core` 0.8 and 0.9 began reporting those as TSRX2009 and TSRX2001.
