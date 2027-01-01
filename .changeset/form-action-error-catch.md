---
'octane': patch
---

Show the error of a `<form action={fn}>` action in the `@catch` around the form,
as an error of `useTransition` or `useActionState` and as in React. It used to go
to the console only, so visitors never learned that their save had failed.
Without a `@catch`, nothing changes: the error is reported and the page stays.
