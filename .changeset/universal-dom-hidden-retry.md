---
'octane': patch
---

Stop a universal root, such as a scene in `@octanejs/three`'s `Canvas`, from rendering over and over while the DOM hides it. This happened when a panel in the scene got its data while a sibling in the same `@pending` boundary was still waiting, or while an `<Activity>` around the scene was hidden. If the panel's data came from a store that changed, the page froze. The panel now shows its content together with the scene.
