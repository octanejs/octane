---
'octane': patch
---

A Vite production build now puts every `module worker` block the page calls, with the modules it imports, into the one worker file at `/_octane/worker.js`, as Rspack builds already did. The worker starts with one request instead of fetching each block's chunks, and then their imports, as calls first reach them. A block's code still runs on its first call, so a block that throws while loading fails only its own calls. The file keeps its name across deploys, so serve it to be revalidated rather than cached as immutable.
