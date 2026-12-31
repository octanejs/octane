---
'octane': patch
---

Run the function given to `start` from `useTransition` when the component that called the hook is gone. A dialog that closes and then calls `start(() => showResult())` lost the update, without an error.
