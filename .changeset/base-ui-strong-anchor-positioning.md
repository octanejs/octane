---
'@octanejs/base-ui': patch
---

Make anchor positioning Strong-ready and declare the Popover, Preview Card, Toast, and Tooltip positioners Strong. A Combobox's lazily flipped side is read from the committed position with `useLayoutSnapshot` instead of copied into state from a layout effect, and it still resets when the popup unmounts.
