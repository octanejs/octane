---
'octane': patch
---

Keep what a visitor typed when a `<form action={fn}>` action throws before it
returns. Octane reset the form as if the action had worked. An action that
returns a promise which rejects already kept the fields.
