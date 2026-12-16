# Skill: Check an Octane change with octane doctor

Use this after changing code in an Octane project and before reporting the task
done. `octane doctor` checks the project's setup and code against the rules of
the `octane` version the project has installed. Each finding carries its fix and
a docs link, and the run ends with a 0–100 score.

## Workflow

1. **Run doctor on the change.** Call the `octane_doctor` tool; its `scope`
   defaults to `changed`. Without the Octane MCP server, run from the project
   root:

   ```sh
   npx @octanejs/cli doctor --scope changed --json
   ```

   The `octane` commands in this skill come from `@octanejs/cli`, not the
   `octane` package, so run them as `npx @octanejs/cli <command>` unless the
   project depends on `@octanejs/cli`.

   `--scope changed` compares the working tree with the merge base of the
   default branch, or with `HEAD` when there is no remote default branch. It
   reports only the code findings the change introduced, plus every setup
   finding, and gives the score before and after the change in
   `scope.before`, `scope.after`, and `scope.difference`. Outside a git work
   tree doctor checks the whole project instead, and `scope.notes` says so.
   Scope `full` (`octane doctor --json`) always checks the whole project.

   When `scope.baseKind` is `HEAD`, the base is the last commit, so anything
   you committed during the task is not checked. Run again with the commit the
   task started from as `base`: `octane doctor --scope changed --base <commit>
   --json`.

2. **Read each finding.** Every entry in `findings` has a `severity`, a
   position (`file`, `line`, `column`), a `message`, a `fix`, and a `docs`
   link. `fix` says what to change; `docs` explains the rule and its
   replacement. A finding with `"compared": false` comes from a project-wide
   check and is reported as it stands now, wherever it is, rather than as
   something the diff introduced. Its errors still fail the run: fix one the
   change caused, and tell the user about one that predates the task.

3. **Fix what the change introduced.**
   - Fix every `error` and `warning` finding. Any `error` makes doctor exit
     with code 3.
   - When `fix` names an `octane analyze --fix` command, run it as written
     from the project root; it edits only the named file. Review the diff.
   - Fix `advisory` findings only in code written for this task. They are
     Strong-mode checks reported in modules that have not opted into Strong;
     they lower the score but never fail the run.
   - Leave `info` findings unless the task is about them; they do not change
     the score.
   - A setup finding has a `null` position. `octane doctor --fix` repairs the
     setup findings that can be repaired automatically.

4. **Run doctor again** until the change introduces no `error` or `warning`
   finding and `scope.difference` is not negative. When `scope.difference` is
   `null` there was nothing to compare, and `scope.notes` says why (no Octane
   module changed, no git work tree, or no compiler installed); stop when no
   `error` or `warning` finding remains.

## Never move the score this way

- Do not edit code the task did not touch to raise the score.
- Do not add `"use strong"` to a module to change how its findings count, and
  do not add suppressions. To adopt Strong mode on purpose, use the
  `migrate-to-strong` skill.
- Do not delete a test, a feature, or a file to make a finding go away.

## Reading the result

- **Incomplete runs.** A non-empty `skipped` list means part of the check did
  not run, for example the deprecation scan when no supported TypeScript is
  installed, or code analysis when `octane` is missing. Treat the run as
  incomplete and say so when reporting.
- **Modules that stopped early.** Checking stopped early in each module listed
  in `partial`, at a parse error, a compile error, or a Strong error. Fixing
  that finding can reveal more findings in the same module, so run doctor
  again.
- **Comparing scores.** Two scores are comparable only when `octaneVersion`,
  `score.scoreVersion`, `rulesSource`, and `score.skipped` all match.
  Upgrading `octane` can change the rules, so never compare scores across an
  upgrade. `scope.before` and `scope.after` from one run are always comparable.
- **Rules source.** `rulesSource` is `package` when the installed `octane`
  ships its rule catalog, `legacy` when an older `octane` falls back to the
  CLI's copy (no Strong advisories and no deprecation findings), and `none`
  when no compiler was found (setup checks only).
