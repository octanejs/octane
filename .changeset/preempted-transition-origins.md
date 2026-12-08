---
'octane': patch
---

Apply every update of a time-sliced transition that an urgent update preempts.

When a transition or `useDeferredValue` render updated several components and
yielded, an urgent update rolled the whole render back but restarted only the
component that was rendering when it yielded. The other components kept their
old content, and `isPending` turned off with the transition half-applied. A
transition `root.render` lost its new props the same way. The restarted
transition now renders every component the rolled-back attempt rendered, in the
order it rendered them, and renders the root's latest request again.
