---
'octane': minor
---

Universal renderers can opt into `useLayoutSnapshot` and the layout phase API (`RenderingPhase`, `getPhase`, `readLayout`, `writeLayout`, `flushLayoutSync` and `setLayoutSnapshotTiming`) with `capabilities: ['layout-snapshot']`. Measurements run in one read pass after a commit's layout effects, or in the layout queue's next frame with `setLayoutSnapshotTiming('frame')`, and a changed snapshot schedules an urgent update. `getPhase` reports universal commits as WRITE, measurements and `readLayout` tasks as READ, and everything else as IDLE. `octane/universal` and `octane/universal/native` export the layout queue the DOM runtime uses, so an app has one queue. Renderers without the capability, Lynx included, still reject these imports, now with a message that names the capability.
