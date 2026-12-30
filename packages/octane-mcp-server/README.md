# @octanejs/mcp-server

MCP server for agents working with [Octane](https://github.com/octanejs/octane).

It serves two audiences:

- **Octane users** (any project): skills and tools for bridging React packages
  to Octane, engineering production-grade applications and libraries, migrating
  React components to `.tsrx`, understanding Octane's intentional divergences
  from React, and setting up SSR. These work anywhere; the skills ship inside
  this package.
- **Octane maintainers** (the octane monorepo): repo triage, validation
  planning, benchmark and React-test-port automation. These tools register
  only when the server detects an octane monorepo checkout at its root.

## Install

```bash
npm install -g @octanejs/mcp-server
```

For local development inside the octane repository:

```bash
pnpm --filter @octanejs/mcp-server start
```

## MCP transport

The server uses stdio transport.

```json
{
  "mcpServers": {
    "octane": {
      "command": "octane-mcp-server"
    }
  }
}
```

Set `OCTANE_REPO_ROOT` to point the server at an octane checkout (enables the
maintainer tools):

```json
{
  "mcpServers": {
    "octane": {
      "command": "octane-mcp-server",
      "env": {
        "OCTANE_REPO_ROOT": "/path/to/octane"
      }
    }
  }
}
```

## Tools (always available)

The server initialization instructions stay short, because they are injected
into every session whether or not it touches Octane: one orienting sentence and
a pointer to `octane_engineering_plan`. Outside the monorepo they also name the
handoff checks, typechecking with `tsrx-tsc` and calling `octane_doctor`,
because hosts that defer tool loading show an agent only tool names until it
loads one. The correctness, performance-evidence, self-review, and handoff
requirements live in that tool response, so they stay reachable even on hosts
that do not discover skills. Each tool description says when to call it.

### `octane_engineering_plan`

Returns structured engineering gates for application, library, or
framework-core work. Framework-core plans always require hot-path analysis,
comparable baseline/candidate performance evidence, the maintainer core and
performance skills, a second review of the final diff, and explicit residual
risk reporting. In repo mode, the response also includes validation commands for
the supplied paths. A framework-core request outside repo mode returns a blocking
condition directing the client to configure `OCTANE_REPO_ROOT`, because the
required maintainer skills and repository validation are otherwise unavailable.
Outside the monorepo, application and library plans typecheck with `tsrx-tsc`
and hand off through `octane_doctor`.

```json
{
  "scope": "framework-core",
  "changeKind": "performance",
  "paths": ["packages/octane/src/runtime.ts"]
}
```

### `octane_bridge_react_package`

Scans a React package (by name from `node_modules`, or any source directory by
path) for React API usage and returns an Octane compatibility report: which
APIs map one-to-one, which need rewrites (`forwardRef`, class components,
synthetic `onChange`, `react-dom/server` imports), whether a
framework-agnostic core can be reused verbatim, whether an official
`@octanejs/*` binding already exists, an overall verdict (`bridgeable`,
`bridgeable-with-rewrites`, `needs-rework`), and a step-by-step plan.

```json
{ "package": "jotai", "projectRoot": "/path/to/my-app" }
```

The event scan is host-aware: it recommends `onInput` only for direct standard
text-host wiring that appears to mean “every edit.” It leaves component callbacks,
selects, checkboxes/radios, dynamic input types, and explicitly intentional native
text commits alone.

APIs that map one-to-one but whose usual React idioms Strong mode rejects
(`useRef`, `useLayoutEffect`) carry a `strong` note
naming the replacement, and the plan gains one conditional step for ports that
will compile in Strong mode.

### `octane_strong_explain`

Explains a Strong mode diagnostic. Call it when a compile error or an
`octane analyze` finding has an `OCTANE_STRONG_*` code, or when migrating a
module to Strong mode. With `code` (full, such as
`OCTANE_STRONG_RENDER_REF_READ`, or short, such as `RENDER_REF_READ`, in any
case), it returns the code's severity, what it detects, the replacement, the
docs URL, the Octane primitives involved, and every migration recipe that names
it, with before/after code. With `recipe` (such as `lazy-ref`), it returns that
recipe. With neither, it returns the index of codes by section and the recipe
list. An unknown code returns an error that lists the closest codes.

```json
{ "code": "RENDER_REF_READ" }
```

The text comes from `src/strong-diagnostics.json`, which
`pnpm strong:diagnostics` generates from the compiler's catalog
(`packages/octane/src/compiler/strong-diagnostics.js`). The hosted server at
`mcp.octanejs.dev` serves the same text through the `@octanejs/mcp-server/strong`
export.

### `octane_doctor`

Runs `octane doctor --json` on the project and returns its report: setup
checks, compiler diagnostics, Strong advisories, and deprecations, each with its
fix, and a 0–100 score. Call it after changing code and before reporting the
task done. `scope` is `changed` by default, which reports only what the change
introduced against the merge base, or against `base` when given; `full` checks
the whole project. `projectRoot` defaults to the server's working directory.
An argument the tool does not define, such as `cwd` for `projectRoot`, is an
error rather than ignored, so a misnamed path never checks another project.

```json
{ "scope": "changed" }
```

The doctor is the `@octanejs/cli` this package depends on. It reads its rules
from the `octane` the project has installed, and runs in a child process, so the
project's compiler never writes to the MCP channel. A failing run still returns
the report; a usage error, such as a `base` git cannot find, returns an error.

### `octane_move_to_worker`

Moves slow handler, effect or render work into a `module worker` block. Call it
when the development long-task warning names a slow call in a Strong module, with
the `file`, `line` and `column` the warning prints (`name` sets the export's name,
and `strong` treats a module without the directive as Strong, for a project that
compiles every module in Strong mode).

```json
{ "file": "src/Editor.tsrx", "line": 31, "column": 2 }
```

Where a worker helps, it writes the file: the work becomes an export of the
file's `module worker` block, and its place calls the export, reading event
fields first, keeping only the latest handler call's result, aborting an
effect's call from its cleanup, and reading a `useMemo` or render result with
`use()`. Where a worker would not help, it returns the warning's verdict and
alternative, and leaves the file alone. The project's own `octane/compiler`
makes the edits, so the server needs no compiler of its own.

### `octane_bindings`

Returns the map of React packages with maintained `@octanejs/*` ports. The map
lives in `src/bridge.js` (`KNOWN_BINDINGS`), and its tests derive the complete
binding package set from the workspace manifests, so adding a published binding
without registering its React-package mapping fails CI.

### `octane_skill`

Returns a skill by name. Bundled skills (shipped with this package):

- `bridge-react-package`: the full workflow for porting a React library.
- `build-octane-software`: production engineering, performance, validation,
  and adversarial self-review gates for Octane code.
- `migrate-react-component`: React JSX to `.tsrx` conversion reference.
- `migrate-to-strong`: moving a module or app to Strong mode, from
  `octane analyze --strong-preview` through the coverage baseline, with the
  React idiom replacements and the non-fixes to avoid.
- `octane-doctor`: checking a change with `octane_doctor`, or
  `npx @octanejs/cli doctor --scope changed`, before finishing, fixing what it introduced from each finding's fix and docs
  link, and keeping the score from dropping.
- `react-divergences`: Octane's intentional differences from React.
- `setup-ssr`: server rendering and hydration setup.

When running inside the octane monorepo, the skills from `.rulesync/skills` are
also available: `authoring-tsrx`, `octane-react-library-port`, `bug-hunter`,
`concise-code`, `create-a-pr`, `handle-issue`, `octane-core-extend`, `triage`,
`performance-audit`, `perf-review`. A test compares this map against the directory in both
directions, so a new skill cannot stay unreachable here. This tool reads the RuleSync source, and
`pnpm rules:generate` writes the per-agent copies (`.claude/skills/`,
`.github/skills/`, `.cursor/skills/`, `.gemini/skills/`) from the same text, so
hosts that discover skills natively and hosts that call this tool see the same
thing.

### Drive a running app: `octane_app_*`

Eleven tools drive one page of an Octane app's Vite development server in Chromium,
with a clock the agent owns. `octane_app_open` injects `octane/agent` ahead of the
app's scripts, so Octane's test clock (`installTestClock` from `octane/testing`)
owns the runtime's time from boot. Between two operations nothing moves: timers,
frames, transitions, Suspense reveals and effects wait until the agent moves time,
so there are no sleeps and no timing flakes.

| Tool | What it does |
| --- | --- |
| `octane_app_open` | Open a dev server URL and run its start-up work to idle. |
| `octane_app_tree` | The page's accessibility tree as ARIA YAML, followed by a second YAML document of `.tsrx` source locations for rendered elements and components when devtools is active (`sources: false` omits it). |
| `octane_app_state` | Mounted components' `useState`/`useReducer` values plus active signals (`signal$`, `derived$`, `query$`) with their keys, status, and values. A `derived$` or `query$` whose inputs changed since it last ran, and that nothing has read since, has status `stale` with the value it computed then, which may be out of date. Needs `octane({ devtools: true })`. |
| `octane_app_perf` | Per-component render counts, DOM mutation counts, and the main-thread time of each handler, effect, cleanup and render call site since the last call. Needs `octane({ devtools: true })`. |
| `octane_app_hydration` | Structured hydration mismatch reports (component, expected vs. actual, source location) since the last call (`all: true` returns all). Needs `octane({ devtools: true })`. |
| `octane_app_tap` | Click a target. |
| `octane_app_type` | Fill a text field, optionally pressing Enter. |
| `octane_app_clock` | `advance` by ms, go to the next `frame`, or `settle` everything the clock holds. |
| `octane_app_screenshot` | A PNG of the page. |
| `octane_app_logs` | Console messages and page errors since the last call. |
| `octane_app_close` | Close the page and its browser. |

A target is a `testId`, an ARIA `role` with an optional accessible `name`,
exact `text`, or a CSS `selector`. After a tap or typing, the driver runs the work
that input made due, as the browser would in that input's own task, but does not
move the clock: an effect that waits for the next frame waits for
`octane_app_clock`.

The driver needs Playwright beside the server (`npm install -D playwright` and
`npx playwright install chromium`); the other tools do not. The clock owns
Octane's own scheduling, not the app's own `setTimeout` calls. A page the driver
did not open never loads `octane/agent`, so a person using the same dev server
sees real time.

## Tools (octane monorepo only)

### `octane_project_map`

Returns `AGENTS.md`: the RuleSync-generated root rule, covering what Octane is,
which source owns which behavior, the intentional divergences from React, and the
validation commands. CI fails if it drifts from its source in `.rulesync/rules/`.

### `octane_triage_paths`

Classifies repository-relative paths by Octane area (compiler, core runtime,
SSR, ecosystem binding, vite-plugin, deploy adapter, evals, website,
mcp-server, benchmark, docs, RuleSync source).

### `octane_validate_plan`

Recommends validation commands for changed paths and task kind. Core task plans
include the quick benchmark ratio gate in addition to core tests, typechecking,
and repository-wide formatting.

### `octane_scaffold_react_port`

Runs `scripts/scaffold-react-port.mjs` for an upstream React test file and
optionally writes the generated Vitest skeleton to an output file.

### `octane_benchmark`

Runs benchmark suites through the unified runner (`node benchmarks/bench.mjs`):
one manifest suite by name (`js-framework`, `todomvc`, `weather-app`,
`hydration-interactivity`, `hydration-stress`, `lifecycle-memory`,
`controlled-form`, `external-store-fanout`, `external-store-integrations`,
`scheduler-responsiveness`, `suspense-recovery`, `event-delegation`,
`application-composition`, `scaling-curves`, `dev-form-diagnostics`,
`behavior-root-events`, `radix-collection-order`, `router-dispatch`,
`floating-tree-navigation`, `manifest-cache-invalidation`, `vite-client-assets`, `activity`,
`streaming-ssr`, `streaming-backpressure`, `ssr-final-metadata`, `ssr-final-replay`,
`audit-981-coverage`, `view-transitions`,
`compiler-throughput`, `tsrx-component-graph`, `codegen-size`, `hook-memo`, `body-ownership`,
`transition-hooks`, `template-call-memo`, `tsrx-renderer-selection`, `bundle-size`, `bundle-reachability`, `three-renderer`,
`three-bundle-size`, …)
or every suite with `all`; `quick` selects the reduced-iteration smoke pass. The
suite list mirrors the runner manifest and `node benchmarks/bench.mjs --list`.

### `octane_issue_context`

Uses the GitHub CLI (`gh`) to fetch an issue and returns structured issue
context plus lightweight triage hints. Requires `gh` installed and
authenticated.

## Development

```bash
pnpm --filter @octanejs/mcp-server test
pnpm --filter @octanejs/mcp-server start
```
