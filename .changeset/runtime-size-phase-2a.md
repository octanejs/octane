---
"octane": patch
---

Gate optional ViewTransition capabilities (`scope="element"`, lifecycle callbacks, and nested `parentEnter`/`parentExit` relays), transition hook cue/falling-edge machinery (`useTransition`/`useActionState`/`useOptimistic`), and deferred `Hydrate` strategy/replay machinery behind creator-installed drivers so bundles that only use basic `<ViewTransition>`, `startTransition`, or independent `<Hydrate>` islands omit unused client runtime code.
