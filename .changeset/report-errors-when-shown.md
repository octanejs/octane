---
'octane': patch
---

Report an error to `onCaughtError` when its message shows, and only once.

If a part failed and the message of its `@catch` had to wait for data, the error was reported before anybody saw the message, and again when it showed. An error was also reported if another update repaired the part before the message showed. Now it's reported with the update that shows the message. The callback then sees the page with the whole update, and not the one before it.
