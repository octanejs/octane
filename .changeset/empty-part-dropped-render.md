---
'octane': patch
---

Keep a component that still loads its data in its place when a transition is interrupted.
If its branch then also showed a part behind it, such as an inner `@try`, that part could
appear in front of the component, stay on the page after the branch was switched off, and
make the next switch fail.
