---
'@octanejs/base-ui': patch
---

Make Tabs, ScrollArea, and `useMediaQuery` Strong-ready. The Tabs activation direction is state linked to the selected value and the registered tabs instead of a snapshot copied by a layout effect, and the automatic selection fallback runs when the tab list reports new registrations instead of in a layout effect. ScrollArea's effects read the inputs they re-run for, and `useMediaQuery` looks up `matchMedia` from its store instead of reading `window` during render. Their contexts, data attributes, utilities, and the media query hook join the Strong declaration.
