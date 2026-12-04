---
'@octanejs/base-ui': patch
---

Make the popup viewport Strong-ready and declare the Popover, Preview Card, Tooltip, and Menu viewports and the Popover, Preview Card, and Tooltip entry points Strong. The viewport now follows the store's trigger and payload changes from a store subscription, which copies the outgoing content when the trigger changes, instead of copying the content DOM after every commit and starting the transition from layout effects. The Strong declaration grows from 716 to 727 modules.
