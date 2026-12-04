# Upstream provenance

- Repository: https://github.com/floating-ui/floating-ui
- Release: `@floating-ui/react@0.27.19`
- Commit: `d8020ee98c702caa31fa9b4d929ca782c6b58c59`
- Source roots: `packages/core`, `packages/dom`, `packages/react`,
  `packages/react-dom`, and `packages/utils`
- Test roots: `packages/react/test` and `packages/react-dom/test`
- License: MIT
- npm integrity:
  `sha512-31B8h5mm8YxotlE7/AU/PhNAl8eWxAmjL/v2QOxroDNkTFLk3Uu82u63N3b6TXa4EGJeeZLVcd/9AlNlVqzeog==`

`upstream/` is a byte-exact, hash-verified tree from that commit. The pristine
lane runs the original React and React DOM runtime suites with the commit's
React 18.2.0, React DOM 18.2.0, Testing Library, tabbable 6.2.0, and Vitest
3.0.9 versions. The adapted lane regenerates the same tests under
`tests/upstream/` from `audit/upstream.lock.json`, then applies only the
reviewed patches in `audit/upstream-patches/`.

Both runtime lanes register the same 307 upstream cases. The pristine lane has
301 passes and six upstream-declared skips. The adapted lane crosswalks the
same 301 executed identities: 276 are compatible passes and 25 use Vitest's
`fails` modifier as executable negative controls for documented Octane
divergences. The same six upstream skips remain explicit non-evidence. See
`audit/runtime-crosswalk.json`, `audit/expected-failures.json`, and
`audit/upstream-skips.json`; no skipped or expected-failure case is counted as
an adapted compatibility pass.

The two original `index.test-d.tsx` programs also compile in pristine and
adapted type lanes. Their `@ts-expect-error` assertions are negative controls:
removing the expected diagnostic makes the typecheck fail.

The pristine type lane uses the commit's TypeScript 5.4.2,
`@types/react@18.3.19`, and `@types/react-dom@18.3.1`. The adapted lane uses
`tsrx-tsc` and records the permitted React-to-Octane transforms and the
combined-entry-point diagnostics in `audit/type-parity.json`.

The package's older differential lane remains supplemental evidence: it
compiles one repository fixture for React and Octane and compares independent
hook placement output. Real Chromium layout and `autoUpdate` coverage remains
in the ordinary `floating-ui-browser` project.

## Positioning-only entry

The `@octanejs/floating-ui/react-dom` entry tracks `@floating-ui/react-dom@2.1.9` at
[`12d94738472e922e1b3fa31b02b2b61b9ed77e6a`](https://github.com/floating-ui/floating-ui/tree/12d94738472e922e1b3fa31b02b2b61b9ed77e6a/packages/react-dom).
The npm tarball integrity is `sha512-JDjEFGCpImxDCA7JJKviA0M9+RtmJdj0m/NVU5IMgBK+AmZouAQQ7/+2GLH0GXXY0YMw9oXPB8hKdbPYg5QLYg==`.
The positioning hook and reactive middleware have the same runtime implementation as the vendored 2.1.8 sources.
The 2.1.9 declarations accept explicit `undefined` in optional arrow padding and positioning options.

## Strong positioning modules

`src/useFloating.ts`, `src/autoUpdate.ts`, and the modules `useFloating` imports
(`src/internal.ts` and `src/utils/position.ts`) are declared Strong in `package.json`, so
Strong consumers such as `@octanejs/base-ui` reach only Strong modules for positioning
(octanejs/octane#3259). `useFloating` keeps upstream's results with Strong-legal forms:

- Linked state stabilizes deep-equal middleware in the same render, replacing
  upstream's render-phase setter.
- Linked state also clears `isPositioned` in the render that closes, replacing
  upstream's layout-effect update.
- An effect event publishes each computed position instead of `flushSync`. Octane
  commits an urgent update in the same microtask checkpoint, before paint, and an
  effect event keeps it urgent while an async Action is in flight.
- The element effect aborts its own position request on cleanup, so a position
  computed for replaced elements or options is not published.
- An effect event reads the latest `whileElementsMounted`.

The package keeps manual hook slots. The compiler does not infer an omitted dependency
array in manual-slot modules, so the effects keep explicit arrays that it proves
equivalent to their inputs.
