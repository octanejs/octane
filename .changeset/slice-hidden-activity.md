---
'octane': minor
---

Cooperatively time-slice transition-priority `<Activity>` renders (offscreen hidden prerendering, updates triggered inside hidden `<Activity>` subtrees, hiding, and revealing) across ~5 ms frame slices with urgent-input preemption, per-slice insertion-effect isolation on hidden suspension, and deferred post-slice DOM hiding and ref/effect reconnection.
