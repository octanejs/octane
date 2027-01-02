---
'octane': patch
---

Show a component that loads data where it belongs when a transition renders in steps.
If a step ended right before the component, and the component then had to wait for its
data, it could be missing from the page, appear behind the list it stands in front of,
or stop the update with an error.
