---
'octane': patch
---

Fix a list that stays empty after its data has arrived. It happened in production
builds when a transition rendered the list again while its rows, or something
beside the list, were still waiting for their first data, and the transition was
long enough to be split into slices. The list stayed empty until its items
changed.
