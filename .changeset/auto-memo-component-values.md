---
'octane': patch
---

Re-render a component handed to a cached call as a value after its module state changes.

A production auto-memo region compared a prop by identity, so a component
passed as a value (`<Slot content={Icon} />`), rendered bare by a callee body
(`{Icon}`), or rendered by a list row kept its first output after the module
state it reads changed. Each prop a callee renders, directly or through a
same-module callee it forwards the prop to, is now witnessed through the proof
of the component it holds, as an imported tag already is. A component without a
proof misses the cache, an object still compares by identity as `React.memo`
compares it, and a list row that renders such a value is no longer skipped on
item identity alone.
