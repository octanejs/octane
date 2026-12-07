# Slicelab

An interactive Octane lab demonstrating why cooperative time-slicing and paused-work reuse matter, directly contrasting three rendering strategies on the same heavy dataset:

1. **Blocking (no time-slicing)**: plain synchronous `setState` freezes the frame heartbeat and blocks typing until every row finishes rendering.
2. **Time-sliced (preempts on input)**: `useTransition` keeps input responsive (`< 16 ms` frames), but an un-memoized interactive composer inside the transitioning parent causes each keystroke to roll back and restart the paused list from row 0 (wasted row renders).
3. **Octane time-slicing + work reuse**: `useTransition` with a memoized composer descendant (or a disjoint sibling beside a Suspense hidden-reveal replay) commits every keystroke immediately while reusing 100% of already-rendered rows (`0` wasted renders).

## Commands

```bash
pnpm --filter slicelab-example dev
pnpm --filter slicelab-example typecheck
pnpm --filter slicelab-example build
pnpm --filter slicelab-example test:e2e
```
