---
'@octanejs/base-ui': patch
---

Make the first batch of form controls Strong-ready: Avatar, Field, Form, Fieldset, Checkbox, CheckboxGroup, Radio, RadioGroup, Switch, and Toggle.

- Their hooks and contexts join the Strong declaration.
- The native inputs of Checkbox, Radio, and Switch no longer set `suppressHydrationWarning`. In Octane it hid nothing: a browser-restored `checked` is not reported.
- Form errors and the avatar fallback follow their props through linked state.
- The avatar image's loading status comes from a loader store, which keeps the cached-image fast path.
- `Field.Error` renders its message list with a keyed `@for`.
