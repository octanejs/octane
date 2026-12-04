---
'octane': patch
---

A function called directly that returns JSX spreading its own unreassigned parameter or local, such as `return <Tag {...props} />`, now builds the element during the call, as `createElement` does, instead of deferring it to render. Such element helpers cost about as much as `createElement` again, rather than about 2.5 times as much. A getter or Proxy trap on the spread object now runs during the call. JSX that reads context or calls functions still defers.
