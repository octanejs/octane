---
'octane': patch
---

`octane/router`: a shallow navigation now supersedes a navigation that is still
waiting. Before, a navigation held by an `onNavigate` listener, an async
`beforeLoad`, or a loading loader could finish after a newer
`navigate(href, { shallow: true })` and commit its page. The browser URL stayed
on the shallow entry while `location$` and the rendered page switched to the
older target.

The shallow navigation, with push or replace, now retires the waiting attempt.
It sets `navigation$` back to idle, and the page and its loaders stay where they
are. An `invalidate()` or `refreshAll()` afterwards reloads the page's own
loaders, not the retired ones. If the retired navigation's loader later
redirects, the router does not follow it.
