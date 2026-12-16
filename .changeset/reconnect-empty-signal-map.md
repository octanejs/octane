---
"octane": patch
---

Fix missed updates when multiple derived signals read the same unset `createSignalMap` key before subscribing. Each reader now follows changes to its fallback and to the saved value.
