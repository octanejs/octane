---
'octane': patch
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

`octane analyze --fix` no longer rewrites `{cond && <X />}` to `@if` where that changes behavior: when the JSX contains a component with children or calls a hook, or when the `&&` is directly inside a component. `OCTANE_STRONG_LOGICAL_JSX` still reports these, and the change is left to you. After `&&` a component receives its children as a value, a string or an element, and a hook belongs to the enclosing component. In an `@if` arm the component receives a render block, and the hook's state ends when the arm hides.
