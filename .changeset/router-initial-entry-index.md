---
'octane': patch
---

Keep the URL and the screen in step when `octane/router` blocks a Back to the
entry the page loaded on.

`createBrowserHistory` now stamps that entry with its key and index when it is
created, using `replaceState` so the URL and the app's own history state are
kept and no entry is added. Before, the entry carried no index, so a Back to it
read the index of the entry being left; a blocker that cancelled that Back then
undid nothing, and the address bar showed the first page while the router kept
rendering the second.
