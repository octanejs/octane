---
'octane': patch
---

`createPortal(open ? props.children : props.other, target)` shows the children of the other component now when the two were written in different components. The portal kept the first ones. The new children start afresh, as in any other element.
