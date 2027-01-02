---
'octane': patch
---

Fix nested loading areas that showed the data of the previous page for good. If
`<Suspense>` or `@try` stands inside another one, such as the reviews below a
product, switching to another product while the reviews were still loading could
show the new product with the old reviews. The inner area now loads the data of
the product that is open. Data that arrives for the inner area while the outer
one still waits no longer leaves it on "loading".
