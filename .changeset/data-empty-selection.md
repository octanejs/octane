---
'octane': patch
---

Keep an older reply from bringing back a deleted row in a list whose `entities`
selector returns nothing while it is empty. The list is now checked again after
any write that changes a record or names a tag, and after a feed changes a
record while a write that returns the list is pending. In a tab that shares an
owner, invalidating an entity the list holds no longer lets an older empty reply
clear it. A list that was already reloading no longer stays stale when a feed
changes one of its records while a write's copy of it is validating.
