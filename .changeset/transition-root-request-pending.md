---
'octane': patch
---

Keep `useTransition`'s `isPending` raised until a `root.render` made inside the transition commits, including while its render is held suspended. A later `root.render` supersedes the held request: a transition request keeps the earlier transition pending until it commits, and an urgent one ends it.
