---
'octane': patch
---

Keep `isPending` raised while a transition's `root.render` is held in one root after a later `root.render` or an unmount supersedes the transition's request to another root.
