---
'octane': patch
---

Skip the hold lookups when only one Suspense boundary holds a transition.

When a held boundary's retry is staged, Octane groups it with the other held
boundaries that share its transition before revealing. A boundary that is the
only one held is its own group, so Octane now returns it without reading any
hold. With several held boundaries, each member's hold is read once. In the
`transition-hooks` benchmark the 64 suspended hold-and-release cycles make 192
fewer `Map.get` calls (1,985 to 1,793).
