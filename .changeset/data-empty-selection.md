---
'octane': patch
---

Keep an older reply from bringing back a deleted row in a list whose `entities`
selector returns nothing while it is empty. Such a list now loads again after a
write to its entity, as a list with rows does, so a created row also shows in
it. Writes to other entities leave it alone. If the list is still empty then
and the reply is equal, it keeps its value, so a component that writes whenever
the list changes settles. If a feed adds or removes a row of the list's entity
while the empty list loads, the list loads again instead of showing the older
reply as current. In a tab that shares an owner, invalidating an entity the list holds
no longer lets an older empty reply clear it. A list that was already reloading
no longer stays stale when a feed changes one of its records while a write's
copy of it is validating.
