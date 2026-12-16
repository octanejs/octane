---
'octane': patch
'@octanejs/rspack-plugin': patch
---

Re-render a component a callee renders from a member of a prop after its module state changes.

A production auto-memo region over a component call compared the props it
passed by identity. A callee that rendered a member of one, such as
`{props.config.icon}` or `const Icon = config.icon; <Icon />`, therefore kept
its first output when the member held a component reading module state that
then changed. The compiler now records each value a body renders as a member
path from its props (`config.icon`). That covers destructured and aliased
members, members handed to another callee, and members a list or render value
reads. A cached call witnesses the value at that path, read without invoking a
getter. Compiler memo exports publish the same paths to importers through the
Vite and Rspack plugins. Text and other values that keep their identity still
hit the cache. A list item's members (`{row.icon}` in a row) are still
compared by item identity.
