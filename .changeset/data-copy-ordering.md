---
'octane': patch
---

Keep a confirmed edit when another tab offers an older copy, and stop a tab's wait for its data worker from aging its reads.

A tab that saved an edit could lose it when another tab, rendered from the
server before the edit, connected to the data worker afterwards: its seed
replaced the edited list, so a checkbox the server had saved showed unchecked
again and the read was no longer marked stale. A tab now declines a copy from
another tab, a seed or a read, loaded before it last found that read outdated,
such as by confirming a write; it keeps showing the edit and reloads on the
next read. A copy loaded after that still replaces the value.

A read a tab started before its data worker connected was dated from when the
tab asked, not from when the worker sent the request. A read with a short
`expire` could stay pending even though the server answered at once, and a seed
rendered while the tab waited could replace the newer value it loaded. A value
a tab loads through its worker now ages from when the worker sent the request,
or from when the tab asked if that was later. Tabs order their copies by when
the worker sent the request, so a tab that joins a read already under way no
longer offers its value as newer than a page rendered since. The worker also
keeps its request times within a millisecond of the clock during a burst of
reads, so a tab can tell which reads started before its edit.
