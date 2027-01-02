---
'octane': patch
---

Keep saving values when the saved stale marks can't be read, for example because they're damaged. That used to turn `persist` off on this and every later start. Now all saved values load again once. The same happens if other tabs save so often that a start can't keep up with their marks.
