---
'@octanejs/codemod': patch
---

Map `react-aria-components` to `@octanejs/aria/components` and `react-stately` to `@octanejs/aria/stately`. Their imports used to become `@octanejs/aria`, which does not export those names. An import of one of their modules, such as `react-aria-components/Button`, stays on React, and the codemod's error now says to import those names from the package itself.
