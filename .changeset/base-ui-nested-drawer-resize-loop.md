---
'@octanejs/base-ui': patch
---

Stop nested drawers from raising `ResizeObserver loop completed with undelivered notifications`. When a nested drawer's content resized while it was open, the parent drawer took the new height in the same resize delivery, and the browser reported an error for the parent popup, and for a viewport sized by it, because both were observed at a shallower depth. A drawer popup now stops observing its size while a nested drawer is present and its height is stored, and measures and observes again once the nested drawer has gone. A popup with no stored height takes its first height from the nested drawer in the same commit. The viewport is observed only when the drawer has snap points, the only reader of its height. The parent still follows the nested drawer, and publishes its own height after the nested drawer closes, before the browser paints.
