---
'octane': patch
---

Finish a time-sliced universal transition render 5 s after it first started, even when urgent work or newer transitions keep restarting it. Each restart used to start a new 5 s clock, so a transition whose render took longer than the gap between urgent updates never committed: for example, a spinner that ticks every 80 ms while `useTransition` is pending, or a Three scene that sets state every frame. A restart that carries the transitions of the render it discarded now keeps that render's start, so once 5 s have passed it renders without yielding and commits. A later, unrelated transition starts its own clock.
