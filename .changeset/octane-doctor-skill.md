---
'@octanejs/mcp-server': patch
---

Add the `octane-doctor` skill. It tells an agent to run `octane doctor --scope changed` before finishing a change, fix what the change introduced from each finding's fix text and docs link, and keep the score from dropping without editing unrelated code, adding `"use strong"`, or adding suppressions. `build-octane-software` now ends by pointing at it.
