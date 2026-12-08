---
'octane': patch
'@octanejs/lynx': patch
---

Reject `module server` and `module worker` blocks in Lynx files, and stylesheet imports inside `module worker`.

Renderer validation gains `forbiddenModuleBlocks`. Both Lynx presets forbid
both kinds, because Lynx has neither a web Worker nor a server RPC transport.
Other universal renderers keep module blocks unless their config forbids them.

A `module worker` block that imports a stylesheet (`.css`, `.scss`, `.less`,
and the other style languages, with any query) now fails with
`OCTANE_WORKER_MODULE_IMPORT`: the worker has no document to style.
