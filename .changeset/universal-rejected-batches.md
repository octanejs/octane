---
'octane': patch
---

Fix universal roots losing work when the host rejects a batch or an unmount. If a render or another unmount started right after the rejection, the root could go back to the props of an older render, lose content whose data had loaded, or not show an update until something else rendered. `flushUniversalSync()` also no longer throws when a root has an update waiting for the host to answer its unmount.
