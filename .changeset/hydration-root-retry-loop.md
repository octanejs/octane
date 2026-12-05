---
'octane': patch
---

Stop a hydrating root from retrying in a microtask loop while it waits on a
suspension. When a root with server signal seeds suspended outside any boundary,
for example on a `lazy()` import, rolling back the attempt released the seeded
reads and woke the root's own retry. The retry suspended and rolled back again,
once per microtask, until the wakeable settled. The page never yielded to a task,
so a pending import could not finish, and `act()` ran out of memory. The root now
ignores that release, since the next attempt adopts the same seeds and reads the
same values. It waits for the wakeable as before, and a change to a signal the
attempt read live still retries it.
