# Skill: Build production-grade Octane software

Use this before creating or materially changing an Octane application, component,
library binding, or framework integration. It is the quality baseline for work
performed with Octane's MCP tools; task-specific skills add syntax and migration
details but do not replace these gates.

## Start with the contract

1. State the user-visible behavior, inputs, failure states, accessibility needs,
   and server/hydration expectations before choosing components or hooks.
2. Inspect the current project conventions, package versions, compiler/Vite
   configuration, existing tests, and official `@octanejs/*` bindings. Do not
   invent an API that current sources do not expose.
3. Identify the important user journey and its likely performance budget: initial
   JavaScript, render/hydration work, interaction latency, network/data work, and
   memory lifetime.

## Design for Octane's performance model

- Keep stable work outside reactive updates. Avoid state that can be derived,
  effects that only mirror state, and subscriptions broader than the component
  needs.
- Use keyed `@for` blocks for dynamic collections with stable domain keys. Keep
  item components focused so an item update does not rebuild unrelated work.
- Prefer the platform and Octane's compiled directives over runtime abstraction
  layers. Do not import React runtime packages or ship React-created JSX trees.
- Keep expensive parsing, sorting, formatting, and object construction off common
  render paths; memoize only when the avoided work and invalidation rules justify
  the retained state.
- Use native event semantics. `onInput` is the per-edit event for text controls;
  do not add synthetic `onChange` compatibility or event wrapper allocation.
- Style with sibling-scoped `<style>` blocks and assigned theme blocks
  (`const theme = <style>…</style>`, `class={theme.card}`,
  `<style apply={theme} />`) instead of a CSS-in-JS runtime. A block styles
  the items beside it and everything below them, never the element that
  contains it: put it beside the element in a fragment
  (`<><style>…</style><div>…</div></>`), inside `@{ … }` and directive bodies
  too. Keep block CSS static and pass runtime values through custom
  properties. A block inside a control-flow branch ships its CSS whichever
  branch renders, so keep branch-only rules small.
- For SSR, avoid client/server data divergence and duplicate fetches. Exercise
  hydration with production-compiled output and preserve abort/error behavior.
- Treat bundle size and dependency cost as performance. Check for an official
  binding before adding a compatibility layer or a second framework runtime.
- Publish every importable `.tsrx`, `.tsx`, `.ts`, and `.js` module as authored
  and point package exports at that source. Do not ship Octane compiler output;
  let the consuming application compile the source with its own toolchain.
- When you do port a React package yourself, work from a pinned copy of that
  release's source kept beside your port, cover its exports rather than the demo
  path, and write down what parity could not reach. The `bridge-react-package`
  skill has the procedure.

## Validate behavior and performance

- Test realistic public behavior: rendered output, native events, focus,
  accessibility state, errors, loading, cleanup, and hydration when used.
- Include empty, loading, error, repeated-interaction, and large-data cases that
  can expose stale state, duplicate work, or unbounded retention.
- Typecheck with `tsrx-tsc`: the project's `typecheck` script when it runs
  `tsrx-tsc`, otherwise `tsrx-tsc --noEmit -p tsconfig.json` from
  `@tsrx/typescript-plugin`, the script `octane init` scaffolds. Inside the
  Octane monorepo, use `octane-tsc -p <tsconfig>`. Plain `tsc` cannot read
  `.tsrx`: it reports `.tsrx` imports as missing modules (TS2307) and checks
  none of their types.
- Use a production build for final validation. Measure the important user journey
  before and after performance-sensitive changes under comparable conditions.
- For streamed interactions, measure input, request dispatch, first content read,
  first text in the DOM, and its first presented frame separately. Before
  suppressing a repeated publication, test the same value on a replacement or
  still-unadopted owner and a changed value while an acknowledgment is pending.
- Do not claim that code is faster because it is shorter, uses memoization, or
  causes fewer apparent renders. Report measured results and the command or
  procedure that produced them; call inconclusive measurements inconclusive.

## Adversarial self-review

Before handoff, reread the complete diff and try to reject it:

1. Can a simpler design preserve the contract with less state, indirection, or
   retained data?
2. What happens for empty, large, rapid, nested, failing, aborted, and unmounted
   cases?
3. Are effects cleaned up, async results made stale safely, and subscriptions
   scoped to their consumers?
4. Does the same code work in development, production, SSR, and hydration modes
   that the project supports?
5. Did an optimization move work to startup, the server, garbage collection, or
   another component rather than remove it?
6. Are accessibility, security, diagnostics, and maintainability at least as
   strong as before?

Fix findings, rerun the relevant checks, and review the final diff again. Finish
with the `octane-doctor` skill. Report validation, measured performance evidence, improvements made during self-review,
and any residual risk. Never hide an unverified path behind “all tests pass.”
