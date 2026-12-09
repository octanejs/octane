---
'octane': minor
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

Strong mode reports signal writes (`.set()`), component state/reducer updates, and DOM writes inside `derived$` computations at compile time (`OCTANE_STRONG_DERIVED_WRITE`), whether the `derived$` is declared at module scope, in a store factory, or inside a component. Async `derived$` loaders awaiting `fetch` or `module server` functions and writes in `action$` or event handlers remain valid.
