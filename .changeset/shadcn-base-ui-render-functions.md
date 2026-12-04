---
'@octanejs/shadcn': patch
---

The Base UI components pass Base UI's `render` prop a function instead of an element. That covers Select's icon and item indicator, the Dialog and Sheet close buttons, the AlertDialog actions, Pagination's links, and the Sidebar's tooltip trigger. Each merges Base UI's props with `mergeProps`, as the element form did. `Button`'s `className` now accepts Octane's class values, which Base UI passes to `render` functions.
