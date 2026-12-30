---
'octane': patch
---

Fix two problems with a transition that starts in a universal root after a render has finished and before the host has accepted it, as can happen on Lynx.

- A state that this render reset, with `useLinkedState` or by setting it when a prop changed, no longer goes back to its previous value on the next urgent update.
- In a component whose list the host draws from template programs, the transition's value no longer shows before the transition is ready.
