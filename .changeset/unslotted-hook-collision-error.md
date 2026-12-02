---
'octane': patch
---

Development builds now throw when a custom hook from a module Octane did not compile calls a second base hook that would share the first one's state. Such a module gives its hooks no slots of their own, so each one takes the custom hook's call site as its slot. That slot holds the state of one hook, plus one `useSyncExternalStore`, whose state sits under keys derived from it; a second hook of either kind used to share it silently, breaking both. The new error names the second hook and how to compile the module: rename it to `.tsrx`, declare `octane` in its package.json, or pass each hook a stable symbol.
