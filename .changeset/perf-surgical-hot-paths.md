---
'octane': patch
'@octanejs/tanstack-router': patch
---

Optimize hot paths across spread-bearing host elements, keyed list reconciliation, synchronous `useSignal$` compilation, and streaming SSR:

- Fast-path non-form spread host resolution, `data-*` attribute coercion, URL sanitization, `style` identity updates, and plain-to-signal spread binding transitions.
- Avoid per-item property descriptor allocations in `mapSlot`, cache integer list keys (`0..4095`), skip `restampCtxDeps` outside memo chains, and latch `enableDescriptorCapabilities`.
- Omit warm-plan registration for synchronous `useSignal$` chains and reuse a shared `<template>` per document in `parseTemplate`.
- Recognize document roots wrapped in a root Suspense boundary natively in `renderToReadableStream`, reuse a shared `TextEncoder`, discard leaf `done` boundary re-renders post-shell, use stack-length replay snapshots, and remove the redundant `finalizeDocumentShell` wrap in `@octanejs/tanstack-router`.
