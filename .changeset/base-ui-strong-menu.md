---
'@octanejs/base-ui': patch
---

Make Menu Strong-ready and declare Menu and Context Menu Strong. The patient-click flag, which keeps a hover-opened menu open when its trigger is pressed right away, is now held in the menu store and armed when a hover opens the menu, as Popover's store does, instead of being set from each trigger's layout effect. The menu's effects infer their inputs instead of listing them. The Strong declaration grows from 727 to 739 modules.
