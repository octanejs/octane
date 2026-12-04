---
'@octanejs/base-ui': patch
---

Make the hover, dismiss, and list-navigation hooks Strong-ready and declare them Strong. The hover and list-navigation effects run their bodies as Effect Events and re-run on the same inputs as upstream's dependency arrays, so their listeners attach and re-attach on the same changes as before.
