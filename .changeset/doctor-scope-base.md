---
'@octanejs/cli': patch
---

`octane doctor --scope changed --base <ref>` takes the merge base with that branch or commit instead of `origin/HEAD`. Without a remote default branch, the base is `HEAD`, so commits made during a task were not part of the change and a run could pass with exit 0 over them; passing the commit the task started from checks them. `--base` is a usage error when git finds no merge base with it, and without `--scope changed`.
