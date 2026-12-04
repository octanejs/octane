---
'@octanejs/base-ui': patch
---

Make Menu Strong-ready and declare Menu and Context Menu Strong. The trigger's patient-click flag, which keeps a hover-opened menu open when it's pressed right away, is now set from a store subscription when the menu opens, instead of from a layout effect. The menu's effects infer their inputs instead of listing them. The Strong declaration grows from 727 to 739 modules.
