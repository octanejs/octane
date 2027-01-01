---
'octane': patch
---

Fix a crash when a list row changes back before its data has arrived. If a row
of a `.map()` list turned from a plain element into a component that had to wait
for data, such as `row.open ? <Details /> : <li />`, and then back, the update
failed with "Cannot read properties of null (reading 'isConnected')" and the page
kept showing the fallback. If another row started to wait at the same time, the
row that had changed back was missing from the page.
