---
'octane': patch
---

Show a newer `createStore` write once its own data is ready, even while the write it replaced is still suspended. A mounted `use(use(store))` reader used to stay on the old value until the superseded promise settled, and indefinitely if it never did. Writes made together in one transition still reveal together.
