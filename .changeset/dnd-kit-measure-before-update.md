---
"@octanejs/dnd-kit-core": patch
---

A drag keeps the sizes and scroll positions it measured while an async action was running. They used to be measured again when the action finished, so an element that had been removed by then measured as empty.
