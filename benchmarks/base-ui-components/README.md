# Base UI components benchmark

Production-built `@octanejs/base-ui` in headless Chromium. Each lane renders 24 instances of
one component family into a fresh root:

| Lane | Instance |
| --- | --- |
| `select` | `Select.Root` with a trigger, value, and an eight-item popup |
| `menu` | `Menu.Root` with a trigger and an eight-item popup |
| `combobox` | `Combobox.Root` with an input and an eight-item list |
| `dialog` | non-modal `Dialog.Root` with a trigger, title, description, and close button |
| `drawer` | non-modal `Drawer.Root` with a trigger, title, description, and close button |
| `navigation-menu` | `NavigationMenu.Root` with one trigger whose content holds eight links |
| `collapsible` | `Collapsible.Root` with a trigger and a panel |
| `accordion` | `Accordion.Root` with two items, each with a header, trigger, and panel |
| `toast` | one `Toast.Provider` and viewport holding 24 toasts |

Operations:

- `mount`: render all 24 closed instances (for `toast`, add 24 toasts to a mounted provider).
- `rerender`: ten parent re-renders whose `generation` prop reaches every Root and Trigger.
- `open`: open every popup through its controlled `open` prop, or `value` for `navigation-menu`
  and `accordion` (not `toast`). A Collapsible or Accordion panel counts as the popup.

Each sample runs in one browser task and is verified there before the task ends: every row
shows the latest `generation`, and `open` finds all 24 popups in the document. Work a
renderer defers past the flush therefore fails the sample instead of leaving the timed
region. Mount effects, positioning, and toast measurement settle before the timer starts.

The suite exists to A/B the Strong migration of `@octanejs/base-ui` (octanejs/octane#3259),
whose rewrites move store subscriptions, layout effects, and render-element merging on these
paths. `BASE_UI_BENCH_ROOT` builds another installed checkout's Octane and Base UI with this
fixture, so base and head run the same harness:

```bash
BASE_UI_BENCH_ROOT=/absolute/path/to/base node benchmarks/base-ui-components/run.mjs 20
node benchmarks/base-ui-components/run.mjs 20
node benchmarks/bench.mjs --quick base-ui-components
```

Pass lane names after the iteration count to run a subset, and `--no-build` to reuse the
last build.
