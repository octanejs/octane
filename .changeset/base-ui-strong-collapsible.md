---
'@octanejs/base-ui': patch
---

Make Collapsible and the Accordion panel Strong-ready and declare them Strong, which completes the package's Strong declaration. The panel's layout effect still measures between temporary style writes, and a `useTrackedLayoutSnapshot` now publishes its animation type, idle override, and last measured size to render, after every commit that can run that effect. The motion-suppression flags for a panel's first open and for an `Activity` reveal are linked state on `open`. The Strong declaration grows from 790 to 798 modules.
