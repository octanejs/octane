---
'@octanejs/base-ui': patch
---

Make Select Strong-ready and declare it Strong. A multiple Select renders its hidden form inputs as a keyed list, the hidden input no longer suppresses hydration warnings, the positioner follows `alignItemWithTrigger` with linked state while the popup is unmounted, and the popup and item effects read store values through `store.select`. The Strong declaration grows from 739 to 749 modules.
