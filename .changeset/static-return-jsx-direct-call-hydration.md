---
'octane': patch
---

Fix hydration of a return-JSX function whose output is static markup, such as `function Bold() { return <b>hello</b>; }`, when a component calls it directly instead of rendering it as `<Bold />`. The server now returns that markup as the same value the client's call returns, so hydration adopts the server's nodes instead of silently rebuilding them.
