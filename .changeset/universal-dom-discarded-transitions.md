---
'octane': patch
---

Fix three problems with a transition in a universal root inside a DOM boundary, such as a scene in `@octanejs/three`'s `Canvas`.

- A scene transition that waits for data is no longer lost when the DOM drops the render it was part of. This happened when a DOM sibling in the same transition also waited for data, when an update elsewhere on the page interrupted the render, or when the scene was hidden. The scene kept its old content for good, and `isPending` went back to `false`. Other updates of the scene now show as soon as it is back on screen, even if the transition still waits.
- A scene inside a hidden `<Activity>` no longer renders over and over while it has an unfinished transition. The transition now waits until the scene is shown.
- A page transition and a scene transition that interrupt each other no longer restart each other without end.
