---
'octane': patch
---

Fix universal roots losing queued work when a `renderAsync()` call is refused. A call made while a batch awaits acknowledgement, in a layout effect, or during an unmount still rejects, but it no longer cancels a queued transition or a suspended render. On Lynx, a `root.render()` call made before the previous commit was acknowledged could drop a transition for good.
