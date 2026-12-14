---
'octane': patch
---

Fix a transition `root.render` whose render suspends inside an already-visible Suspense boundary in a later time slice. If a component rendered past the 5 ms slice budget and a later component then suspended, the root's new props were handled differently from a suspension in the first slice. Alone, the `root.render` committed its new props around the boundary while the boundary kept its old content. Together with a state update, it was rolled back and never rendered again, so the screen kept the old props after the data resolved and `isPending` turned off. The boundary now holds the `root.render` with the rest of the transition and renders it again once the data resolves, as it already did when the suspension happened in the first slice.
