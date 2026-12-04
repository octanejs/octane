---
'@octanejs/base-ui': minor
---

Make Toast Strong-ready and declare it Strong. The viewport renders its high-priority announcements as a keyed list and reads the store through `store.select`, and a retained toast root resets its swipe state through linked state when a new lifecycle starts. The Strong declaration grows from 779 to 790 modules.

**Behavior change:** Toast's Title, Description, and Action now render when their resolved content is renderable: their `children`, or else the toast's `title`, `description`, or `actionProps.children`. A `render` function that supplies its own children no longer makes an otherwise empty part render, because inspecting the element it returns needs `isValidElement`, which Strong mode rejects. Pass that content as `children` or on the toast instead.
