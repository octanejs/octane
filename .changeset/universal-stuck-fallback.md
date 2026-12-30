---
'octane': patch
---

Fix a universal fallback that never went away. If a transition started while a `@pending` fallback was on screen, suspended, and then threw an uncaught error, the fallback stayed after its own data had loaded. Only an update in the component around it brought the content back. The fallback's retry now survives the failed transition.
