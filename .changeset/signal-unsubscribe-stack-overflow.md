---
'octane': patch
---

Stop a signal from keeping a subscriber after an unsubscribe that ran out of native stack. When a render exhausts the native stack, Octane releases that render's reads with very little stack left. If the stack ran out partway through removing a subscription, the signal kept the subscriber, and running the unsubscribe again found nothing left to remove. Unsubscribing now removes the subscription from both the signal and the subscriber before it makes any call that can run out of stack, so an interrupted unsubscribe can run again and finish, whether the renderer or your own code runs it.
