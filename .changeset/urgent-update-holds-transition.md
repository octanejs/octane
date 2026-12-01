---
'octane': patch
---

An urgent update scheduled in the same tick as a transition now renders first, without the transition's update, as React does. When the transition then suspends inside a revealed boundary, the boundary holds the committed content instead of showing its fallback.
