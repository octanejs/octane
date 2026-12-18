---
'octane': patch
---

Keep explicitly slotted hooks in their own keyed `@for` row. When a parent value changed, later rows could reuse the first row's state and lose their event handlers.
