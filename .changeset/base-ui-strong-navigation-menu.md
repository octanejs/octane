---
'@octanejs/base-ui': patch
---

Make Navigation Menu Strong-ready and declare it Strong. The viewport's inert flag, the trigger's pointer type, and the latch that keeps `keepMounted` content in the portal follow their sources through linked state, and the trigger's content observer and size sync read their refs through Effect Events. The Strong declaration grows from 764 to 770 modules.
