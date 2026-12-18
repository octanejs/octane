---
'octane': patch
---

Keep directive arm reads of locals live when render-time calls can change them, so client rendering and hydration agree with server rendering.
