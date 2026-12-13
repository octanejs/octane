---
'octane': patch
'@octanejs/tanstack-router': patch
---

Optimize hot paths across spread-bearing host elements, keyed list reconciliation, synchronous `useSignal$` compilation, and streaming SSR:

- Fast-path non-form spread host resolution, `data-*` attribute coercion, URL sanitization, `style` identity updates, and plain-to-signal spread binding transitions.
- Avoid per-item property descriptor allocations in `mapSlot`, inline integer list key caching (`0..4095`), and latch `enableDescriptorCapabilities`.
- Omit warm-plan registration for synchronous `useSignal$` chains and reuse a shared `<template>` per document in `parseTemplate`.
- Recognize document roots wrapped in leading range-open comments and empty catch-guard `<template data-oct-b>` placeholders natively in `renderToReadableStream`, reuse a shared `TextEncoder`, discard leaf `done` boundary re-renders post-shell, and use stack-length replay snapshots.
- Remove the redundant `finalizeDocumentShell` wrap in `@octanejs/tanstack-router`'s `renderRouterToStream`, and drain bot-mode streams concurrently with `stream.allReady` so multi-wave Suspense bot responses are fully buffered without backpressure deadlocks.
