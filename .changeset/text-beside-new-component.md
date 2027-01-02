---
'octane': patch
---

Fix text that appeared twice in a server-rendered page. If an element inside a
component's children had two texts next to each other, such as
`<Card><p>Hello {name}{open && <Badge />}</p></Card>`, the page showed
"AnnHello Ann" as soon as the component appeared. Elements beside the component
also stay in the document then, so an iframe in them no longer reloads.
