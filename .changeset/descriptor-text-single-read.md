---
'octane': patch
---

Read a changed `createElement` text child's DOM value once per update instead of
twice. Since commits started applying a render's DOM writes, a root render
compared the new text with the live `nodeValue` and its commit read
`nodeValue` again before writing. The commit now writes the text its render
found different, as compiled text bindings do. Rendered text, Text node
identity, and held, dropped, and externally edited renders end with the same
DOM as before. One edge differs: if the DOM changes to exactly the new text
between render and commit, the commit rewrites the same text, which a
`MutationObserver` sees. The `root-transactions` audit's changed descriptor
text reads drop from 256 to 128 for 128 updates.
