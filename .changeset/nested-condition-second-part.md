---
'octane': patch
---

Show the second part of a condition when it's a condition that waits for data.
In `@if (open) { <><A />@if (more) { <B /> }</> }`, with `use()` in both
components, the page showed `A` and never `B`, and the console said "The child
can not be found in the parent." If only `B` waited, it could stay on the page
after `open` was switched off.
