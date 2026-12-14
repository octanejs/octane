---
'octane': patch
---

Speed up the search for the code in a long Strong handler that can move to a
module worker. The "Move to module worker" action took about 10 seconds on a
handler of 400 statements and now takes a few milliseconds, and it still picks
the same code. The development long-task notes no longer miss a region of
several statements in a handler of 60 or more statements.
