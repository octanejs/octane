---
'octane': patch
---

Fix a `startTransition` update that could get lost after a page with nested `@pending`s had shown its data in several steps and was then removed.
