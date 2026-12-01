---
'octane': patch
---

Start `installTestClock` on a whole millisecond, so timers and intervals report exact elapsed times instead of picking up floating-point error from a fractional `performance.now()` origin.
