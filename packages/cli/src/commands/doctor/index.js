import { defineCommand } from '../../kernel/command.js';
import { EXIT, usageError } from '../../kernel/errors.js';
import { summarizeProject } from '../../kernel/project.js';
import { fail, skip } from './check.js';
import { CATEGORIES, CHECKS } from './registry.js';
import { analyzeCode } from './code.js';
import { scoreFindings } from './score.js';
import { compareScope, readAtBase, resolveBase, resolveChanges, uncompared } from './scope.js';
import { loadRules } from './rules.js';
import {
	hasErrors,
	identify,
	isRepairable,
	renderCode,
	renderFindings,
	renderScope,
	renderScore,
	renderSummary,
	setupFindings,
	toJson,
} from './report.js';

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {import('../../kernel/project.js').Project} project
 * @param {import('./check.js').Check} check
 * @returns {Promise<import('./check.js').CheckResult>}
 */
async function runCheck(ctx, project, check) {
	if (check.applies && !check.applies(project)) return skip('Does not apply to this project');
	try {
		return await check.run(ctx, project);
	} catch (error) {
		// One broken check must not hide the other twenty.
		return fail(`Check failed to run: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export default defineCommand({
	description:
		'Inspect the project for the configuration and dependency mistakes that break Octane\n' +
		'quietly: a duplicated runtime, a missing JSX source, plain tsc over .tsrx.',
	flags: {
		fix: { type: 'boolean', description: 'Apply the repairs that are mechanical and unambiguous.' },
		only: {
			type: 'string',
			repeatable: true,
			placeholder: '<id>',
			description: 'Run a single check by id. Repeatable.',
		},
		category: {
			type: 'string',
			placeholder: '<name>',
			choices: CATEGORIES,
			description: 'Run only one category of checks.',
		},
		scope: {
			type: 'string',
			placeholder: '<scope>',
			choices: ['full', 'changed'],
			description:
				'`changed` reports only the code findings your change introduced, against the merge base.',
		},
		base: {
			type: 'string',
			placeholder: '<ref>',
			description:
				'With `--scope changed`, take the merge base with this branch or commit instead of origin/HEAD.',
		},
	},

	async run(ctx, input) {
		const selected = CHECKS.filter((check) => {
			if (input.flags.category && check.category !== input.flags.category) return false;
			if (input.flags.only?.length > 0 && !input.flags.only.includes(check.id)) return false;
			return true;
		});

		if (selected.length === 0) {
			throw usageError('No checks matched.', 'Run `octane doctor --help` to see the filters.');
		}
		if (input.flags.base !== undefined && input.flags.scope !== 'changed') {
			throw usageError(
				'`--base` applies only with `--scope changed`.',
				'Run `octane doctor --scope changed --base <ref>`.',
			);
		}

		const project = ctx.project();
		const setupOnly = input.flags.only?.length > 0 || Boolean(input.flags.category);
		// Before any check or fix, so a `--base` git cannot resolve changes nothing.
		const base =
			input.flags.scope === 'changed' && !setupOnly
				? await resolveBase(ctx, project.root, input.flags.base)
				: null;
		ctx.ui.intro('octane doctor');

		const spinner = ctx.ui.spinner(`Checking ${project.root}`);
		/** @type {import('./report.js').Finding[]} */
		const findings = [];
		for (const check of selected) {
			findings.push({ check, result: await runCheck(ctx, project, check) });
		}
		spinner.stop(`Ran ${selected.length} check(s)`);

		if (input.flags.fix) await applyFixes(ctx, project, findings);

		renderFindings(ctx, findings);
		renderSummary(ctx, findings);

		const changes =
			base === null || 'unavailable' in base ? base : await resolveChanges(ctx, project.root, base);
		const available = changes !== null && 'gitRoot' in changes ? changes : null;
		const current = setupOnly ? project : ctx.refreshProject();
		const code = await checkCode(ctx, current, setupOnly, available);
		const setup = setupFindings(findings);
		/** @type {import('./report.js').ScopeReport} */
		let scope = {
			mode: 'full',
			base: null,
			baseKind: null,
			changedFiles: [],
			before: null,
			after: null,
			difference: null,
			notes: [],
		};
		let reported = code.findings;
		if (changes !== null && 'unavailable' in changes) {
			scope.notes.push(changes.unavailable);
		} else if (available !== null) {
			const known = new Set([...current.sourceFiles, ...current.tsrxFiles]);
			const changed = new Set(
				available.files.filter((change) => known.has(change.absolute)).map((change) => change.file),
			);
			scope = {
				...scope,
				mode: 'changed',
				base: available.base,
				baseKind: available.baseKind,
				changedFiles: available.files.map((change) => change.file),
			};
			if (changed.size === 0) {
				reported = uncompared(code.findings);
				scope.notes.push('No Octane module changed, so there is no code score to compare.');
			} else if (code.rulesSource !== null && code.rulesSource !== 'none') {
				const compared = compareScope({
					root: project.root,
					changed,
					current: code.findings,
					base: code.base,
					baseSources: code.baseSources,
					setup,
					skipped: code.skipped,
				});
				reported = compared.reported;
				scope.before = compared.before;
				scope.after = compared.after;
				scope.difference = compared.after.value - compared.before.value;
			} else {
				reported = [];
			}
		}
		const report = {
			...code,
			findings: identify(project.root, [...setup, ...reported]),
		};
		renderCode(ctx, report);
		renderScope(ctx, scope);
		if (scope.after === null) renderScore(ctx, scoreFindings(report.findings, report.skipped));

		return {
			exitCode: hasErrors(report.findings) ? EXIT.DIAGNOSTIC : EXIT.OK,
			json: toJson(findings, summarizeProject(project), report, scope),
		};
	},
});

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {import('../../kernel/project.js').Project} project
 * @param {boolean} setupOnly
 * @param {import('./scope.js').Changes | null} changes
 * @returns {Promise<Omit<import('./report.js').CodeReport, 'findings'> & { findings: import('./code.js').CodeFinding[],
 *   base: import('./code.js').CodeFinding[], baseSources: Map<string, string> }>}
 */
async function checkCode(ctx, project, setupOnly, changes) {
	if (setupOnly) {
		return {
			octaneVersion: null,
			rulesSource: null,
			findings: [],
			skipped: [{ name: 'code', reason: 'setup checks only' }],
			partial: [],
			notes: [],
			base: [],
			baseSources: new Map(),
		};
	}
	const rules = await loadRules(project.root);
	if (rules.source === 'none') {
		return {
			octaneVersion: rules.version,
			rulesSource: 'none',
			findings: [],
			skipped: [{ name: 'code', reason: 'octane has no compiler installed' }],
			partial: [],
			notes: ['Code was not checked: no octane compiler is installed in this project.'],
			base: [],
			baseSources: new Map(),
		};
	}
	const spinner = ctx.ui.spinner('Checking code');
	const byAbsolute = new Map(changes?.files.map((change) => [change.absolute, change]));
	const scope = changes && {
		files: new Set(byAbsolute.keys()),
		baseSource: (/** @type {string} */ absolute) => {
			const change = byAbsolute.get(absolute);
			return change ? readAtBase(ctx, changes, change) : Promise.resolve(null);
		},
	};
	const analysis = await analyzeCode({ project, rules, scope: scope ?? undefined });
	spinner.stop(`Checked ${project.tsrxFiles.length} .tsrx file(s) and the project's .tsx`);
	return { octaneVersion: rules.version, rulesSource: rules.source, ...analysis };
}

/**
 * Repair what can be repaired, then re-run those checks so the report shows the
 * state after the edit rather than the state that prompted it.
 *
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {import('../../kernel/project.js').Project} project
 * @param {import('./report.js').Finding[]} findings
 */
async function applyFixes(ctx, project, findings) {
	const repairable = findings.filter(isRepairable);
	if (repairable.length === 0) return;

	if (ctx.dryRun) {
		for (const finding of repairable) {
			finding.fixed = { changed: false, message: 'would be fixed (--dry-run)' };
		}
		return;
	}

	const confirmed = await ctx.ui.confirm({
		message: `Apply ${repairable.length} fix(es) to this project?`,
		flag: '--yes',
		initial: true,
	});
	if (!confirmed) return;

	for (const finding of repairable) {
		const fix = /** @type {NonNullable<typeof finding.check.fix>} */ (finding.check.fix);
		try {
			finding.fixed = await fix(ctx, project);
		} catch (error) {
			finding.fixed = {
				changed: false,
				message: `fix failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (finding.fixed.changed) {
			finding.result = await runCheck(ctx, ctx.refreshProject(), finding.check);
		}
	}
}
