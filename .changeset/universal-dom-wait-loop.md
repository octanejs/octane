---
'octane': patch
---

Stop a universal root inside a DOM boundary, such as a scene in `@octanejs/three`'s `Canvas`, from rendering over and over while it waits for data. This happened when a panel in the scene was already waiting behind its own `@pending` fallback, an update made the whole scene wait, and the panel's data arrived first. If the panel's data came from a store that changed, the page froze.
