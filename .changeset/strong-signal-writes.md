---
'octane': patch
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

Strong mode treats a signal write as a state update. `.set()` on a handle whose
name ends in `$` now reports the same diagnostics as a state setter call: during
render (`OCTANE_STRONG_RENDER_STATE_UPDATE`), synchronously in effect setup or a
callback ref (`OCTANE_STRONG_EFFECT_STATE_UPDATE`, `OCTANE_STRONG_REF_STATE_UPDATE`),
inside a state or signal updater (`OCTANE_STRONG_IMPURE_UPDATER`), and after a
request an effect starts without cleanup (`OCTANE_STRONG_EFFECT_DATA_FETCH`). A
module function that writes a signal is checked only where a component or hook
calls it while rendering, so actions called from event handlers stay valid.
