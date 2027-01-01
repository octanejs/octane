---
'octane': patch
---

Show the error of an action that runs in a `useTransition` even if the `@catch`
waits for data and there is no `@pending` around it. `onCaughtError` got the
error, but the page stayed as it was, even once the data was there. `isPending`
now stays true until the error shows. "Maximum update depth exceeded" had the same
problem when a chain of updates was too long.

If you start again while the error waits and that works, the page shows the new
result. The newest start of a `useTransition` decides what shows, as in React.
The error of an older one, or of an action that removes its component, goes to
`console.error`.
