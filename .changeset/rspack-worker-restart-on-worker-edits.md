---
'@octanejs/rspack-plugin': patch
---

Restart the `module worker` host on the Rspack dev server only when a rebuild changes the worker's code, as the Vite plugin does. Every hot update used to start a new worker, which reset its module state and rejected the calls in flight, even when the edit touched only the page or a stylesheet. Under HMR the page's runtime now holds the hash of the worker's build, which a hot update changes only when the edit reaches the worker, including through a module that the page and a block both import. The worker restarts before the update's modules run, so the calls they make reach the new worker.
