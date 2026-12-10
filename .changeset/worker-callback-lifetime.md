---
'octane': patch
---

Match `module worker` calls on the server to the browser, and keep the late answers of page callbacks. On the server, aborting a call's signal now rejects the call at once, as in the browser, instead of resolving with whatever the export returns, such as a partial result. A page callback's throw now reaches the export there as a copy, as in the browser: an error keeps its name, message and stack, and any other value arrives as its structured clone. Aborting a signal after its call has returned no longer rejects a page callback's answer that is still on its way. In the browser, an answer that arrives after its worker stopped or restarted no longer moves the buffers it marked.
