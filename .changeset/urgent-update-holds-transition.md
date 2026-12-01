---
'octane': patch
---

An urgent update scheduled in the same tick as a transition now renders first, without the transition's update, as React does. This applies whether the urgent update is to the transition's own component or to one below it, and also when `flushSync`, `act()` or a discrete event flushes both together. When the transition then suspends inside a revealed boundary, the boundary holds the committed content instead of showing its fallback. For `octane/router`, a layout that reads `useNavigation()` now keeps the current screen during a loading navigation.
