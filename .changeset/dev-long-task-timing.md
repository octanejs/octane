---
'octane': minor
'@octanejs/devtools': minor
'@octanejs/mcp-server': patch
---

Time event handlers, effects, effect cleanups and component renders in
development, and warn about long tasks.

A development build now measures the main-thread self time of each delegated
event handler, effect body and cleanup, and component render: its own time, less
the timed calls nested in it. A call over 50 ms, the Long Tasks API threshold,
logs one console warning per call site, naming the handler's element, the effect
hook or the component, with its source location. The warning is silent when
`NODE_ENV` is `test`, and production builds contain none of this code.

Profile builds also keep the times per call site, with each effect located at
its own line: `profiler.timings()` returns calls, total and maximum self time,
calls over 16 ms and calls over 50 ms. The DevTools Profiler tab lists the
slowest call sites, and the agent driver's `perf()` (the MCP `octane_app_perf`
tool) reports them since its previous call.
