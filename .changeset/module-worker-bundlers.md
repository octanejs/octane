---
'octane': minor
'@octanejs/rspack-plugin': minor
---

Run `module worker` blocks in Vite and Rspack apps. The page's calls go to one worker at `/_octane/worker.js`: Vite loads each file's block on its first call, and Rspack bundles every block into the worker. Other files import a block's exports from `x.tsrx?octane-worker`. On the dev server, editing a block, or a module that only the worker imports, restarts the worker with the new code without reloading the page.
