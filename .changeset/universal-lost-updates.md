---
'octane': patch
---

Fix universal roots losing an update that waits for data. The props of a suspended `root.render()` no longer go back to the previous ones when another update interrupts a time-sliced transition, or when the host rejects its batch or an unmount. This includes `undefined` or `null` as the new props. An urgent update that suspended the root now commits once its data arrives, also when another component updates in between.
