---
'octane': patch
---

Show the latest context value in consumers after an urgent update preempts a time-sliced transition. A consumer the interrupted attempt had already rendered, including one whose discarded render skipped its context read, could keep its old output for good.
