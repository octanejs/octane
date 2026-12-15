---
'octane': patch
---

Make a universal `root.render` or `renderAsync` inside `startTransition` part of that transition. It used to render urgently: `useTransition`'s `isPending` fell before the request committed, and a `universalTry` boundary that already showed content switched to its fallback. Now `isPending` stays raised until the request commits, the boundary keeps its content, and `root.render` returns the suspended attempt while the new tree waits for data. Urgent work on the root while the request is held renders against the previous input.
