---
'@octanejs/mcp-server': minor
---

Add an `octane_doctor` tool that runs `octane doctor --json` on the project and returns its report, so an agent can check its change without installing `@octanejs/cli`. `scope` is `changed` by default and takes a `base`. `octane_engineering_plan` now asks application and library work to run it before handoff. The `octane-doctor` skill calls the tool first, and its command-line fallback is `npx @octanejs/cli doctor`, because the `octane` package installs no `octane` command.
