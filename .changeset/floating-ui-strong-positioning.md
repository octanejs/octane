---
'@octanejs/floating-ui': patch
---

Declare the positioning modules, `useFloating` and `autoUpdate`, as Strong. Middleware stabilization and the `isPositioned` reset now use linked state in the same render. Each computed position is published from an effect event instead of `flushSync`, and stays urgent while an async Action is in flight. A position computed for elements or options that the hook has since replaced is no longer published.
