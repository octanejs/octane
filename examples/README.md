# Octane examples

These applications are both runnable demonstrations and release-gated browser
fixtures. They exercise Octane through complete user journeys and retain
consumer-visible regressions that are too broad for an isolated unit test.

The machine-readable [`catalog.json`](catalog.json) is generated from each
application's `example.json`. It records rendering modes, dialects, bindings,
framework features, commands, browser journeys, and deterministic fault
scenarios. See the [product examples roadmap](../docs/examples-roadmap.md) for
the delivery waves and the distinct regression responsibility of each app.

Harbor demonstrates React hosting Octane through `OctaneCompat`. For smaller
examples of both directions, open the [Playground](https://octanejs.dev/playground)
and choose **OctaneCompat in React (multi-file)** or
**ReactCompat in Octane (multi-file)**. The
[React compatibility guide](https://octanejs.dev/docs/react-compat) explains
which renderer owns each subtree and how to configure their compilers.

## Current applications

| Application | Purpose | Validation |
| --- | --- | --- |
| [Cartlane](cartlane) | A commerce checkout using native form actions, server functions, pending state, streaming SSR, and hydration | Strict TypeScript support code, production client and server builds, and validation, idempotency, offline recovery, and hydration Playwright journeys |
| [Cinebase](cinebase) | A film and television catalog using Apollo Client, request-scoped data, streaming SSR, and hydration | Strict TypeScript support code, production TSRX client build, deterministic server fixtures, and SSR/hydration Playwright journeys |
| [Draftboard](draftboard) | An SVG whiteboard using native pointer capture, high-frequency updates, and imperative refs | Strict TypeScript support code, production TSRX build, and pointer, keyboard, identity, and recovery Playwright journeys |
| [Flowboard](flowboard) | An issue and project board using dnd-kit, refs, keyed identity, and portaled interaction surfaces | Strict TypeScript support code, production TSRX build, and pointer, keyboard, identity, and recovery Playwright journeys |
| [Gridlab](gridlab) | A virtualized spreadsheet using independent row and column virtualizers, native clipboard events, and composition-safe editing | Strict TypeScript support code, production TSRX build, and virtualization, focus, clipboard, IME, and recovery Playwright journeys |
| [Harbor](harbor) | A server-rendered React 19 pricing page hosting Octane islands through OctaneCompat — shared contexts, island events, SSR-seeded data, and boundary fault routing | Strict TypeScript support code, streaming React SSR server, and pre-hydration, round-trip, provider-flip, and fault-recovery Playwright journeys |
| [Hacker News](hacker-news) | The same routed reader in React-style TSX and TSRX, with Suspense, StyleX, deterministic data, SSR, and hydration | Strict TypeScript support code, both production client builds, shared Playwright journeys across both dialects |
| [Lexical Playground](lexical-playground) | A real rich-text editor using the Octane Lexical binding, including history, formatting, decorator portals, and a slash picker | Strict TypeScript support code, production TSRX build, production-preview Playwright journeys |
| [Mailroom](mailroom) | An email client using Remix Router fetchers and navigation blockers, durable drafts, and an offline outbox | Strict TypeScript support code, production TSRX build, and deep-link, draft, blocker, outbox, and recovery Playwright journeys |
| [Pagecraft](pagecraft) | A document workspace using Lexical, contenteditable selection, deep links, and overlapping autosaves | Strict TypeScript support code, production TSRX build, and selection, formatting, navigation, autosave, and recovery Playwright journeys |
| [Pulseboard](pulseboard) | An analytics console using Visx, TanStack Table, live measurement, and virtualized operational logs | Strict TypeScript support code, production TSRX build, and chart, measurement, table, virtualization, and recovery Playwright journeys |
| [Relay](relay) | A team workspace using a real SSE boundary, optimistic messages, reconnect replay, anchored history, and portaled threads | Strict TypeScript support code, production TSRX build, deterministic event service, and realtime, identity, keyboard, and recovery Playwright journeys |
| [Shelf](shelf) | A reading list on `octane/data`: one set of contracts and one server, with server-rendered Octane and React pages that hydrate from the server's data, and an Octane page hosting a React island that shares its store | Strict TypeScript for every page and the server, production client and server builds, and SSR/hydration, optimistic, refusal, lost-reply, offline, account-isolation, and cross-renderer Playwright journeys |
| [Signal Chat](signal-chat) | A ChatGPT-style lab using streaming SSR signals, independent panels, deferred adoption, cancellation, and reproducible captures | Production client/server builds, strict TSRX typechecking, HTTP captures, and early-input, catch-up, fault, and cancellation Playwright journeys |
| [Slicelab](slicelab) | An interactive responsiveness lab comparing blocking renders, preempt-only time-slicing, and Octane cooperative time-slicing with paused-work reuse | Strict TSRX typechecking, production TSRX build, and 3-mode comparison, Suspense hidden-reveal reuse, and mid-slice error-recovery Playwright journeys |
| [Storybook](storybook) | A client-rendered React Storybook workbench hosting native Octane components through OctaneCompat | Strict TSRX and React story typechecking, static Storybook build, and Controls, native interaction, scoped style, and lifecycle Playwright journeys in development and static modes |
| [Streambox](streambox) | A video platform using native media events, a persistent player node, and TanStack Virtual comments | Strict TypeScript support code, production TSRX build, local seekable media, and playback, identity, virtualization, navigation, and recovery Playwright journeys |
| [Threadline](threadline) | A social timeline using Zustand, optimistic mutations, keyed prepends, and live composer state | Strict TypeScript support code, production TSRX build, and navigation, identity, rapid-interleaving, and rollback Playwright journeys |
| [Wayfinder](wayfinder) | A streaming travel planner using parallel `use()`, out-of-order Suspense reveals, request aborts, and CSP-safe hydration | Strict TypeScript support code, production client/server builds, and SSR adoption, streaming, abort, CSP, and recovery Playwright journeys |
| [Workbench](workbench) | A Tauri v2 desktop task runner using suspending IPC commands, command state with refetch, and a detachable event subscription | Strict TypeScript support code, production TSRX build, a Rust backend beside a mock IPC bridge, and streaming, isolation, and recovery Playwright journeys |
| [Electron Shell](electron) | An Electron desktop task runner using `@octanejs/electron` IPC hooks, command state with refetch, a detachable event subscription, desktop helpers, and a main-process Menu | Strict TypeScript support code, production TSRX build, a mock IPC bridge for browser CI, an optional Electron shell, and streaming, isolation, desktop-helper, and recovery Playwright journeys |

## Repository commands

```bash
pnpm examples:catalog        # regenerate examples/catalog.json
pnpm examples:catalog:check  # validate manifests and catalog freshness
pnpm examples:catalog:test   # exercise invalid manifest contracts
pnpm examples:runner:test    # exercise sharding, timing, and failure propagation
pnpm examples:shared:test    # exercise shared process lifecycle helpers
pnpm examples:build          # build every example for production
pnpm examples:e2e            # run every Playwright journey with per-app timing
pnpm examples:e2e -- --shard=1/3 # run one deterministic CI shard
pnpm examples:static:check   # catalog + orchestration + shared-helper tests
pnpm examples:check          # catalog + helper tests + production builds
```

Every example's strict TypeScript gate is part of the root `pnpm typecheck`.
`pnpm typecheck:files examples/<app>/tsconfig.json` checks one application.

The browser-launch scripts currently target a POSIX shell, matching the Ubuntu
CI gate and local macOS/Linux workflows. The ordinary application `dev`,
`typecheck`, and `build` commands do not depend on those launch scripts.

Browser journeys run in three app-level CI shards rather than inside the Vitest
matrix. The planner keeps each application internally serial, weights its
declared journeys and repeated execution modes, and assigns every catalog app
to exactly one shard. Each application reports its duration to the log and the
GitHub step summary. The protected `typecheck` context aggregates the workspace
typecheck, static example checks, and all browser shards so the examples remain
a single merge gate.

The package validation job also builds Pulseboard and Wayfinder from packed
Octane and binding tarballs in temporary consumers outside the workspace. These
canaries catch export, peer-layout, raw-source compiler, and metaframework SSR
build failures that workspace links can hide; the full browser journeys remain
on the ordinary source checkout.

## Adding an application

An application under `examples/<id>` must be a private workspace package and
provide the standard `typecheck`, `build`, and `test:e2e` scripts. Add an
`example.json` matching [`example.schema.json`](example.schema.json), regenerate
the catalog, and keep every referenced journey executable.

Use the helpers in [`_shared/e2e`](_shared/e2e) for dynamic server addresses,
safe child-process cleanup, and browser console/page-error diagnostics. CI data
must be local and deterministic; an optional live-data demo mode may exist, but
committed tests cannot depend on it.

Playwright assertions should stay at the consumer observation boundary:
rendered content, navigation, focus, selection, scroll, live form or media
state, events, refs, errors, and accessibility. Do not assert compiler helper
names, hydration marker spelling, or other private implementation details.

When an example uncovers an Octane or binding bug, retain the meaningful app
journey and add the smallest realistic behavioral regression to the owning
package. Fix the owning package rather than hiding the failure behind an
example-only workaround. Record the provenance in the
[product example regression ledger](../docs/product-example-regressions.md),
including the consumer symptom, classification, package regression, retained
journey, fixing change, and status.

The same ledger requirement applies when investigation shows that the defect is
application-owned. A temporary compatibility workaround is acceptable only when
its entry names an owner, the upstream issue or blocked layer, an exact removal
condition, and the journey that must still pass after removal. Undocumented or
open-ended compatibility code is not a completed example fix.
