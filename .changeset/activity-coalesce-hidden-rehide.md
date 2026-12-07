---
'octane': patch
---

Scan a hidden `<Activity>` range once per commit when many of its descendants update together.

Since transition `<Activity>` renders became time-sliced, every descendant
render queued its own re-hide on the root's commit, and each one walked the
whole hidden range. A flush that updated 256 rows under one hidden Activity
ran 256 range scans and 65,536 hidden-display checks. The commit now runs only
the last queued re-hide for each Activity, after every insert before it, so the
same flush scans the range once. An entry whose later re-hide was dropped or
moved by an unwound render still runs.
