# @zag-js/react upstream contract

## Pin and source boundary

| Field | Value |
|---|---|
| Package | `@zag-js/react` |
| Version | `2.0.0-next.9` (prerelease, npm dist-tag `next`) |
| Canonical tag commit | `ec6e8959090a28c06241bd9b8c71bbb0d283eeba` |
| Supported upstream range | exactly `2.0.0-next.9` |
| React oracle | `19.2.7` with `@types/react@19.2.7` and `@types/react-dom@19.2.3` (`catalog:zag-react-oracle`; upstream develops against `19.3.1`) |
| Testing Library oracle | `@testing-library/react@16.3.2` (`catalog:zag-react-oracle`; satisfies upstream `^16.3.2`) |
| jsdom oracle | `29.0.1` (`catalog:zag-react-oracle`; upstream develops against `^31.0.0`) |
| Pinned tree integrity | `audit/upstream.lock.json` (fingerprint `14213a17b26389f3c46350998f28dfc433030dd08c622e8a3ea6c9d64e909f2b`; per-file git blob shas) |
| License | MIT, © Chakra UI (`LICENSE.upstream`, hash-matched to the lock) |

Repository: `https://github.com/chakra-ui/zag.git`. The npm artifact publishes
compiled `dist/` output. The framework adapter source and its Vitest suite at
this pin live under `packages/frameworks/react` in the canonical repository.
They are committed byte-exact under `packages/zag/upstream/` and pinned by
`audit/upstream.lock.json`, which records each file's git blob sha — its
content address in the upstream repository — so the committed copy verifies
offline against the pinned commit (`pnpm react-port:materialize run --check`).
The adapted suite regenerates into `tests/upstream/` (git-ignored) from the
pristine bytes plus the lock's mechanical `adaptedRewrites`; no mapped file
needs a divergence patch or a skip. Framework-agnostic `@zag-js/core`,
`@zag-js/types`, and `@zag-js/utils` at the same version are reused unchanged and
are not reimplemented here. Zag v2 adapters no longer use `@zag-js/store`.

## Runtime export crosswalk

| Upstream export | Octane disposition | Evidence |
|---|---|---|
| `useMachine` | Ported to Octane hooks in `src/machine.ts` | `tests/upstream/*.test.{ts,tsx}`, `tests/differential/machine.test.ts` |
| `normalizeProps` | Ported in `src/normalize-props.ts` with documented text-host event rewrite | Framework-contract: `tests/conformance/upstream-surface.test.ts`. Not an upstream-suite identity; see Intentional divergences. |
| `Portal` | Ported in `src/portal.ts` | Differential: `tests/differential/portal.test.ts`. Framework-contract / SSR pins: `tests/conformance/machine.test.ts`, `tests/ssr/server.test.ts` (not counted as React-parity identities). |
| `mergeProps` | Re-exported from `@zag-js/core` | Structural export inventory in `tests/conformance/upstream-surface.test.ts` |
| `useSyncExternalStore` | Re-exported from Octane | Structural export inventory in `tests/conformance/upstream-surface.test.ts` |

## Intentional divergences

- **Text-host `onChange` → `onInput`.** Upstream `normalizeProps` is an identity
  normalizer. Octane rewrites React-style text-entry `onChange` to native
  `onInput` for `normalizeProps.textarea` and `normalizeProps.input` when the
  type is a text-entry host (`text`/`search`/`url`/`tel`/`password`/`email`/
  `number`, plus missing/invalid types that HTML defaults to text).
  `<select>` and non-text inputs (`checkbox`/`radio`/`file`/`date`/`range`/
  …) keep native `onChange`. Upstream has no cases for this export; the rewrite
  is pinned by `tests/conformance/upstream-surface.test.ts` and recorded in
  `status.json`.
- **Repeated `context.set` in one task.** Octane's `set` passes the value just
  written to the next functional update and to `onChange`, as Zag's Vue, Svelte,
  Solid and vanilla adapters do. `@zag-js/react` and `@zag-js/preact` pass the
  last committed value, so a second `set(n => n + 1)` before a render has no
  effect there.
- **Portal ref / children shape.** Container refs use Octane's structural
  `{ current: HTMLElement | null }` rather than `React.RefObject`. Compiled
  Octane children blocks portal as one unit so component scope is preserved;
  ordinary value children keep upstream's per-child portal behavior. Mount /
  disabled / root-node behavior is compared against
  `@zag-js/react@2.0.0-next.9` in `tests/differential/portal.test.ts`.

## Test-suite disposition

The Vitest runtime suite under `packages/frameworks/react/tests` at this pin is
locked under `packages/zag/upstream/tests` and runs on both lanes. All 128
cases that pass on React pass on Octane, one for one.

| Upstream artifact | Disposition | Notes |
|---|---|---|
| `activity`, `bindable`, `machine`, `nested-states`, `pre-start-events`, `registry`, `replaces`, `stable-apis`, `unmount-before-start` | Ported one-for-one | Same file names under `tests/upstream/` |
| `strict-mode`, `watch-effect-strict` | Ported one-for-one | React's `StrictMode` mounts twice in development and Octane's mounts once. Zag v2 starts a machine once either way, so both frameworks give the asserted results. |
| `query-input` | Ported one-for-one | Upstream imports the sibling `query-input` source; both lanes use the published `@zag-js/query-input@2.0.0-next.9`, released from the same commit. `fireEvent.change` becomes `fireEvent.input`, Octane's per-edit event. |
| `watch-effect` | Ported one-for-one | Upstream skips one case in its React adapter. It is skipped here for the same reason, recorded in `audit/runtime-case-dispositions.json`. |
| `render.ts` | Ported helper | `tests/upstream/render.ts` |

Parity evidence:

- pristine full suite: `zag-pristine` Vitest project / `tests/upstream-original.test.ts`
- adapted full suite: `zag` Vitest project / `tests/upstream/**/*.test.{ts,tsx}`
- differential (supplementary): `zag-differential` / `tests/differential/*.test.ts`
- pristine types: `packages/zag/audit/type-probes` via `tsc`
- adapted types: `packages/zag/typetests` via `tsrx-tsc`

Conformance and SSR tests remain ordinary `zag` / `zag-ssr` package coverage and
are not counted as adapted upstream-suite identities.
