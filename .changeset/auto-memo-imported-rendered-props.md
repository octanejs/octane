---
'octane': patch
'@octanejs/rspack-plugin': patch
---

Re-render a component handed to an imported callee as a value after its module state changes.

A production auto-memo region over a call to an imported component compared
the props it passed by identity, because the compiler could not see which props
the imported body renders. So `<Slot content={Impure} />`, where both are
imported and `Impure` reads module state, kept its first output after that
state changed, whether written directly, in a callee body, or inside a function
handed to another callee. Each compiler memo export now publishes the props it
renders next to its proof, and the Vite and Rspack plugins hand them to
importers, which witness a value passed to such a prop as they do for a
same-module callee. A callback passed to a prop the callee does not render,
such as an event handler, still compares by identity and keeps the cache.
