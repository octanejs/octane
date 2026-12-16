---
'octane': patch
---

Keep a resumed tab's `octane/data` reads hidden until the shared owner confirms the account after the tab resumes.

A tab that froze while its heartbeat ping was unanswered could take the owner's
late answer to that ping as confirmation when it resumed. If the account had
signed out while the tab was frozen, its reads briefly showed the signed-out
account's data before the tab retired. Now only an answer to something the tab
asked after it froze shows its reads again.
