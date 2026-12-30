---
'octane': patch
---

Load a module in which an otherwise unused constant, such as `const MemoCard = memo(Card)`, reads something that only a split `<Hydrate>` uses. The page failed with "Card is not defined". With `<Hydrate independent>` it still does.
