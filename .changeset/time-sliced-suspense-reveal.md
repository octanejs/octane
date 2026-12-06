---
'octane': patch
---

Time-slice Suspense hidden-reveal replays (`attemptHiddenReveal`) cooperatively across host tasks when a transition driver is active, including both promise-resolution reveals and transition updates targeting suspended boundaries, with clean rollback and urgent-input preemption.
