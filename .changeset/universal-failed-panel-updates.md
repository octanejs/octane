---
'octane': patch
---

Fix a universal panel that blocks the rest of its root when its data fails to load. Without a `@catch`, every later render threw the same error again. On an asynchronous host such as Lynx, no update showed until the panel got something else to load, and other loading panels could stay on their fallback. The panel now stays on its `@pending` fallback, everything else goes on, and the same error is no longer reported again with every update. `onUncaughtError` runs after that commit, so it can still render or unmount. A `render`, `renderAsync` or `prepare` call that brings the error itself still throws it.
