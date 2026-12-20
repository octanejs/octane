---
'octane': patch
---

Keep completed rows in a paused DOM transition when a component in a later keyed `@for` row updates independently. The edit commits immediately, and the transition resumes with the latest row state.
