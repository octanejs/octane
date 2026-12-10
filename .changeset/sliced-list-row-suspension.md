---
'octane': patch
---

Start every suspending row's request in a keyed or unkeyed list whose transition render yields partway through it. When a time slice ran out inside the list, the rows it left for later slices ran outside the list's row collection, so the first of them to suspend suspended the whole render and the rest did not start until that row's data arrived. Under load, a list of rows that each call `use()` loaded one row at a time. The list now keeps collecting across its slices and suspends once, on every row, after the last slice. A transition fill that suspends this way is discarded, as one that suspends in a single pass is, so a hidden `<Activity>` no longer keeps the fill's other rows and puts the suspended row last when it retries.
