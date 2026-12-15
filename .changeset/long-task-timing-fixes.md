---
'octane': patch
'@octanejs/devtools': patch
---

Fix main-thread timings in profile builds and for element children.

A production-mode profile build, such as `vite build --mode profile`, now
records the handler, effect and render times that `profiler.timings()` returns.
It never warns, and a hookless child keeps its own row. A long-task warning or
timing row for element children now names them as the children of the
component they render in, at the element that passes them, instead of a
compiler-generated `__children` function, and each such element stays its own
call site. A `console.warn` that throws no longer leaves Octane acting as if a
render were still running; its error is rethrown afterwards. The DevTools
Profiler tab now shows handler and effect timings when no component rendered.
