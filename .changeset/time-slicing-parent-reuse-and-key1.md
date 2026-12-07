---
'octane': patch
---

Reuse paused time-sliced transition work across urgent updates inside bailed-out descendants (`memo`, `children` passthrough, and compiler auto-memoized shells) under a shared parent, and cut first-input latency by skipping focused-move bookkeeping on disconnected insertions in `placeDeoptChildren` and splitting the async promise path out of `runTransition`.
