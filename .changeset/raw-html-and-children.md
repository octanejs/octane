---
'octane': patch
---

Fix an element that shows raw HTML at one time and children at another, such as
`editing ? <div><Editor /></div> : <div dangerouslySetInnerHTML={{ __html }} />`.
Switching to a component removed the whole page with the error that only one of
`children` and `dangerouslySetInnerHTML` can be set, and switching back to the
raw HTML didn't run the component's cleanups.
