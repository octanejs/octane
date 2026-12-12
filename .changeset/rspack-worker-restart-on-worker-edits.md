---
'@octanejs/rspack-plugin': patch
---

Restart the `module worker` host after a worker edit on `rspack serve` too. The dev server applies Rspack's HMR plugin itself, outside `plugins`, so the plugin missed it, and the worker kept running its old code until a full reload.
