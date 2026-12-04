---
'@octanejs/base-ui': patch
---

Make Combobox and Autocomplete Strong-ready and declare them Strong. A multiple Combobox renders its hidden form inputs as a keyed list without suppressing hydration warnings, its highlighted chip clears through linked state, and its effects read store values through `store.select` or Effect Events. Autocomplete seeds its uncontrolled value with a lazy initializer and clears its inline value through linked state. The Strong declaration grows from 749 to 764 modules.
