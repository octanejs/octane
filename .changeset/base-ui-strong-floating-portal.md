---
'@octanejs/base-ui': patch
---

Make the floating portal and the floating delay group Strong-ready, and declare the popup roots and triggers that were waiting on them. `FloatingPortal` reads its container and portal node with `useLayoutSnapshot` and takes the portal id from the mounted node, instead of copying them into state from effects and reading the rendered element. The delay group keeps which tooltips are in the instant phase in a store each tooltip reads, instead of one tooltip setting another's state from a layout effect. The Strong declaration grows from 667 to 710 modules.
