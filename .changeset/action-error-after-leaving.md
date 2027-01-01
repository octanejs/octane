---
'octane': patch
---

Keep the page when a `useActionState` action fails after its form has gone. If a
visitor submitted a form, moved on, and the request then failed, the error
replaced the new page with the nearest `@catch`, often the one around the whole
app. Without such a boundary Octane crashed with "Cannot read properties of null
(reading 'insertBefore')", and later errors could go missing. The error of an
action whose component has gone now goes to `console.error`.

An action error that a `@catch` shows now also reaches the root's
`onCaughtError`, once, and it shows even if that `@catch` waits for data.
