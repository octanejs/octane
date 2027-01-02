---
'octane': patch
---

Fix lists that stay incomplete after their data has arrived. It happened when a
list was rendered in slices, which a page does once it uses transitions, while
its rows or something beside the list waited for data. In production builds, a
list stayed empty if its first data was still on the way. In a list that was on
the page already, a new row could be missing, or a row kept its old content. It
stayed like that until the items changed again.
