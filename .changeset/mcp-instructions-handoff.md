---
'@octanejs/mcp-server': patch
---

Outside the Octane monorepo, the server's initialization instructions now also tell agents to typecheck with `tsrx-tsc` and call `octane_doctor` with scope `changed` before reporting a change done. Hosts that defer tool loading show an agent only tool names, so an agent that never calls `octane_engineering_plan` did not see these checks. `octane_doctor` now rejects arguments it does not define, such as `cwd` or `root` for `projectRoot`, instead of dropping them and checking the server's working directory.
