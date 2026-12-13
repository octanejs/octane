---
'octane': minor
'@octanejs/mcp-server': minor
---

Add the "Move to module worker" action. Where the development long-task warning
says a worker helps a slow handler, effect or render in a Strong module, the
`octane_move_to_worker` MCP tool, or `moveToWorker` from `octane/compiler` in an
editor, moves that work into an export of the file's `module worker` block and
calls it in its place. A handler reads its event fields and calls
`preventDefault()` before the call and keeps only its latest call's result; an
effect aborts its call from its cleanup; a `useMemo` callback or render region
reads the result with `use()`. Where a worker would not help, it returns the
warning's verdict and changes nothing.
