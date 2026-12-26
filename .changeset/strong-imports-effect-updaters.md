---
"octane": patch
---

`compiler.strongImports` now checks state updaters inside an imported hook's effects, such as `setWidth(() => window.innerWidth)`. An impure updater or reducer in an imported hook is reported as `OCTANE_STRONG_IMPURE_UPDATER`, as it is in one file, instead of as an impure call during render.
