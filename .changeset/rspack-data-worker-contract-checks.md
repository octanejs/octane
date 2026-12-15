---
'@octanejs/rspack-plugin': patch
---

Check the `octane/data` contracts of modules that only the data worker imports. Since the data worker is built in its own child compilation, an Rspack build skipped the per-module contract rules for a module reached only from a `dataWorker` module, and skipped the whole-program check when only the data worker imported `octane/data/manifest`. The Vite plugin reports both.
