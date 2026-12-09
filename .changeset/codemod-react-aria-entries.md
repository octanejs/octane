---
'@octanejs/codemod': patch
---

Map `react-aria-components` to `@octanejs/aria/components` and `react-stately` to `@octanejs/aria/stately`. Their imports used to become `@octanejs/aria`, which does not export those names.
