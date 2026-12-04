---
'octane': patch
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

Strong mode now accepts `flushSync` where it does its job: in event handlers, interval and external subscription callbacks, and pending promise callbacks, where later code in the same task must observe an update. It no longer reports `OCTANE_STRONG_COMPAT_IMPORT` for a `flushSync` import or namespace access. `unstable_batchedUpdates` and `StrictMode` are still compatibility imports.

The new `OCTANE_STRONG_FLUSH_SYNC` error reports a `flushSync` call that runs during render, including in updaters, reducers, and render callbacks, or in effect setup or cleanup or a callback ref. These are the places where the runtime already reports the call in development. Callbacks that setup defers with `startTransition`, `queueMicrotask`, `Promise.resolve().then`, `setTimeout`, `requestAnimationFrame`, or `requestIdleCallback` count as setup, as they do for state updates. The check follows local helpers, aliases, and Effect Events.

Updates inside a `flushSync` callback are checked as if the callback ran where `flushSync` is called. A continuation of pending work in an effect therefore still needs the cleanup proof that `OCTANE_STRONG_EFFECT_DATA_FETCH` asks for, and the callback cannot hide it. Compiled output does not change.
