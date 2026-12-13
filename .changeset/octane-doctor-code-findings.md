---
'@octanejs/cli': patch
---

`octane doctor` now checks code as well as setup, scores the project, and can check only your change.

- It reports every finding `octane analyze` reports, across `.tsrx` and Octane-owned `.tsx` modules. In modules that have not opted into Strong mode, it also reports Strong checks as advisory findings, and it reports uses of deprecated `octane` and `@octanejs/*` APIs. Rules come from the installed `octane`; an `octane` too old to ship them gets compiler findings from the CLI's own copy.
- Each finding has a category, a severity, its fix, and a docs link, and the run ends with a 0–100 score. JSON adds `findings`, `score`, `rulesSource`, `octaneVersion`, `skipped`, `partial`, and `scope`, and keeps every existing field.
- `--scope changed` reports only the code findings your change introduced against the merge base, with the score before and after. Setup checks still run.
- Behavior change: doctor now exits with code 3 when a code finding has error severity, as `octane analyze` does, and the JSON `ok` field is `false` in the same case (`summary` still counts setup checks only). `--only` and `--category` still run setup checks alone, and `--fix` still repairs setup only.
