---
'octane': patch
---

Defer offscreen capture installation out of `installHydrationDriver()` so plain hydrating roots without effects, refs, signals, presentations, or boundaries tree-shake `CAPTURE_DRIVER`; gate root element-descriptor checks behind `ELEMENT_DESCRIPTORS`, non-void root renderable fallbacks behind `GENERIC_ROOTS_USED`, render-loop warm/context/catch/suspense checks behind their capability flags (`ROOT_SUSPENSE`, `CONTEXT_DEPENDENCIES`, `CATCH_ARM_ENABLED`, `EFFECT_EVENT_UPDATES_USED`), and keyed-list signal-retry/adoption branches behind `(signalDocumentEnabled || ROOT_SIGNAL_OPTIONS) && ROOT_SUSPENSE` and `HOST_BODY`.
