---
'octane': patch
---

Fix transitions that wait for data. When `start` from `useTransition` ran while a component below the hook still loaded the data of a `useDeferredValue`, the transition's change didn't show when the data arrived, and `isPending` stayed `true` until the next update. `isPending` could also stay `true` after another update replaced the data a transition waited for. A transition that updates two roots now shows in each one as soon as its own data is there, unless it also writes a signal, and `isPending` ends once both show it. Several transitions from one `useTransition` show together, because they share one `isPending`. All of this matches React.
