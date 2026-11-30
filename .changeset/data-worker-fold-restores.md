---
'octane': patch
---

A data worker that validates a restored value, a write's reply, a preview, or a read's value it passes on to the other tabs now checks once that JSON keeps the message, in place of walking it twice before sending it to a tab as text. It also writes a read's value for the other tabs as text once, not once per tab.
