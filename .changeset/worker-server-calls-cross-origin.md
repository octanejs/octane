---
'octane': patch
---

Let a `module worker` block call `module server` functions when the worker is served from another origin. Such a worker starts from a `blob:` URL, against which a server call's path didn't resolve, so every call from the block failed. Calls now go to the page's own server, as they do from the page.
