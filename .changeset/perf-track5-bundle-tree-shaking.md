---
'octane': patch
---

Improve production bundle tree-shaking and OXC constant-folding across the client runtime and compiler output so unused signal-owner, binding-handoff, context-epoch, layout-phase, test-clock, transition-batch, visibility-overlay, and hydration-suspense code drops cleanly from bundles that do not use those capabilities.
