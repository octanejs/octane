---
'octane': minor
---

Universal renderers now render transition and `useDeferredValue` work in a later
host task, as the DOM runtime does, instead of in the microtask flush. Urgent
work, such as `useTransition`'s pending state, commits first. A discrete event
commits only its urgent updates. `createUniversalRoot` accepts a `scheduleTask`
option for hosts that post tasks their own way. A host with no timers and no
`scheduleTask` still renders that work in its microtask scheduler.
