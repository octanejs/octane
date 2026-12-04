---
'@octanejs/base-ui': patch
---

Make the popup roots and shared popup utilities Strong-ready: Popover, Tooltip, Preview Card, Dialog, Context Menu, Menubar, NumberField's scrub area, and the popup store, client-point, focus, and typeahead hooks. Listeners that read refs or store state at event time are now Effect Events, effects keep their trigger-only inputs as explicit reads, and forwarded trigger state is memoized on its values. Every module with no Strong errors whose imports are all Strong now joins the Strong declaration, which grows from 378 to 661 modules.
