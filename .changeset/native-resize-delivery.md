---
"octane": minor
"@octanejs/base-ui": patch
"@octanejs/floating-ui": patch
---

Remove `createResizeObserver` from `octane` and `octane/server`. Base UI and Floating UI now handle resizes during native delivery, before paint.

Replace `createResizeObserver(callback)` with `new ResizeObserver(callback)` and `createResizeObserver(callback, Ctor)` with `new Ctor(callback)`. Callbacks no longer coalesce entries across deliveries or wait for a separate task. Avoid changing the size of the observed target from its callback to prevent resize feedback loops.
