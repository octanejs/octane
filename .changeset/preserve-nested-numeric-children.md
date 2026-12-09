---
'@octanejs/codemod': patch
---

Preserve rendered `0` and `NaN` in nested JSX guards when migrating React components to Strong mode. Report guards that still require manual migration rather than silently changing their output.
