---
'octane': patch
---

An awaited `act()` now waits for a `createResizeObserver` delivery that a resize notification queued during its scope. Before, the notification's callback ran in a task after `act()` resolved, so its state updates were reported as "not wrapped in act(...)" and were missing from assertions made right after `act()`. React runs that native callback during the notification, inside the same scope. This was the cause of the intermittent `ComboboxPositioner` act warning in Base UI's nested-popover touch-scroll test, where `@octanejs/floating-ui`'s `autoUpdate` repositions through `createResizeObserver`.
