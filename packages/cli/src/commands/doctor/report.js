import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SYMBOLS } from '../../kernel/ui.js';
import { CATEGORIES } from './registry.js';
import { scoreColor, scoreFindings } from './score.js';

/**
 * @typedef {Object} Finding
 * @property {import('./check.js').Check} check
 * @property {import('./check.js').CheckResult} result
 * @property {import('./check.js').FixOutcome} [fixed]
 */

/**
 * A check reports what it found; its severity decides how much that counts.
 * Everything downstream (glyph, summary, exit code) reads this one function, so
 * the report can never show a red mark next to a count that calls it a warning.
 *
 * @param {Finding} finding
 * @returns {'pass' | 'fail' | 'warn' | 'skip'}
 */
export function level({ check, result }) {
	if (result.status === 'pass' || result.status === 'skip') return result.status;
	return result.status === 'fail' && check.severity === 'error' ? 'fail' : 'warn';
}

/**
 * @param {Finding[]} findings
 * @returns {{ pass: number, fail: number, warn: number, skip: number }}
 */
export function summarize(findings) {
	const totals = { pass: 0, fail: 0, warn: 0, skip: 0 };
	for (const finding of findings) totals[level(finding)]++;
	return totals;
}

/**
 * Only an `error`-severity finding makes the run itself unsuccessful. Warning,
 * advisory, and info findings are advice.
 *
 * @param {readonly { severity: string }[]} findings
 * @returns {boolean}
 */
export function hasErrors(findings) {
	return findings.some((finding) => finding.severity === 'error');
}

/**
 * A finding is worth repairing when it reported a problem and its check knows
 * how to fix it.
 *
 * @param {Finding} finding
 * @returns {boolean}
 */
export function isRepairable(finding) {
	return (
		(finding.result.status === 'fail' || finding.result.status === 'warn') &&
		Boolean(finding.check.fix)
	);
}

/**
 * @param {import('../../kernel/ui.js').Ui} ui
 * @param {Finding} finding
 * @returns {string}
 */
function glyph(ui, finding) {
	const { colors } = ui;
	switch (level(finding)) {
		case 'pass':
			return colors.green(SYMBOLS.pass);
		case 'skip':
			return colors.dim(SYMBOLS.skip);
		case 'warn':
			return colors.yellow(SYMBOLS.warn);
		default:
			return colors.red(SYMBOLS.fail);
	}
}

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {Finding[]} findings
 */
export function renderFindings(ctx, findings) {
	const { ui } = ctx;
	const visible = ctx.verbose ? findings : findings.filter((f) => f.result.status !== 'skip');
	const width = visible.reduce((max, f) => Math.max(max, f.check.title.length), 0);

	for (const category of CATEGORIES) {
		const group = visible.filter((f) => f.check.category === category);
		if (group.length === 0) continue;

		ui.log('');
		ui.log(ui.colors.bold(category));

		for (const finding of group) {
			const { check, result, fixed } = finding;
			const title = check.title.padEnd(width);
			ui.log(`  ${glyph(ui, finding)} ${title}  ${ui.colors.dim(result.message)}`);

			if (result.status !== 'pass' && result.status !== 'skip') {
				for (const line of result.detail ?? []) ui.log(`      ${ui.colors.dim(line)}`);
			}
			if (fixed?.changed) ui.log(`      ${ui.colors.green(`fixed: ${fixed.message}`)}`);
			else if (fixed) ui.log(`      ${ui.colors.yellow(fixed.message)}`);
		}
	}
}

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {Finding[]} findings
 */
export function renderSummary(ctx, findings) {
	const { colors } = ctx.ui;
	const totals = summarize(findings);
	/** @type {string[]} */
	const parts = [];

	if (totals.fail > 0) parts.push(colors.red(`${totals.fail} failing`));
	if (totals.warn > 0)
		parts.push(colors.yellow(`${totals.warn} warning${totals.warn === 1 ? '' : 's'}`));
	parts.push(colors.green(`${totals.pass} passing`));
	if (totals.skip > 0 && ctx.verbose) parts.push(colors.dim(`${totals.skip} skipped`));

	ctx.ui.log('');
	ctx.ui.log(parts.join(colors.dim(' · ')));

	const fixable = findings.filter((finding) => isRepairable(finding) && !finding.fixed);
	if (fixable.length > 0) {
		const noun = fixable.length === 1 ? 'finding' : 'findings';
		ctx.ui.log(colors.dim(`\`octane doctor --fix\` can repair ${fixable.length} ${noun}.`));
	}
}

export const SCHEMA_VERSION = 1;

/** Where each setup check is documented; the check's `docs` slug is the anchor. */
const SETUP_DOCS_URL = 'https://octanejs.dev/docs/cli';

/** Text output shows this many findings and points to `--json` for the rest. */
export const TEXT_FINDING_LIMIT = 30;

export const SEVERITY_ORDER = { error: 0, warning: 1, advisory: 2, info: 3 };

/**
 * @typedef {Object} ReportFinding
 * @property {string} id
 * @property {'setup' | 'compiler' | 'strong-advisory' | 'deprecation'} source
 * @property {string} code a diagnostic code, or the id of a setup check
 * @property {string} category
 * @property {'error' | 'warning' | 'advisory' | 'info'} severity
 * @property {string | null} file project-relative; null for a setup finding
 * @property {number | null} line 1-based
 * @property {number | null} column 1-based
 * @property {string} message
 * @property {string} fix
 * @property {string} docs
 * @property {boolean} [compared] under `--scope changed`: false for a whole-project
 *   finding, reported as it stands rather than compared with the base
 */

/**
 * The failed and warned setup checks, as findings, in the same shape as code
 * findings. `checks` keeps reporting every check.
 *
 * @param {Finding[]} findings
 * @returns {Omit<ReportFinding, 'id'>[]}
 */
export function setupFindings(findings) {
	return findings.flatMap((finding) => {
		const state = level(finding);
		if (state === 'pass' || state === 'skip') return [];
		const { check, result } = finding;
		return [
			{
				source: /** @type {const} */ ('setup'),
				code: check.id,
				category: check.scoreCategory,
				severity:
					state === 'fail'
						? /** @type {const} */ ('error')
						: check.severity === 'info'
							? /** @type {const} */ ('info')
							: /** @type {const} */ ('warning'),
				file: null,
				line: null,
				column: null,
				message: result.message,
				fix: (result.detail ?? []).join(' ') || result.message,
				docs: `${SETUP_DOCS_URL}#${check.docs}`,
			},
		];
	});
}

/**
 * Sort findings by severity, file, line, column, then code, and give each an
 * id that is a fingerprint of its code, file, trimmed source line, and
 * occurrence among findings alike in those, so it survives line shifts.
 *
 * @param {string} root
 * @param {Omit<ReportFinding, 'id'>[]} findings
 * @returns {ReportFinding[]}
 */
export function identify(root, findings) {
	/** @param {string | number | null} a @param {string | number | null} b */
	const compare = (a, b) => (a === b ? 0 : (a ?? '') < (b ?? '') ? -1 : 1);
	const sorted = [...findings].sort(
		(a, b) =>
			SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
			compare(a.file, b.file) ||
			compare(a.line, b.line) ||
			compare(a.column, b.column) ||
			compare(a.code, b.code),
	);
	/** @type {Map<string, string[]>} */
	const lines = new Map();
	/** @param {string | null} file @param {number | null} line */
	const lineText = (file, line) => {
		if (file === null || line === null) return '';
		let text = lines.get(file);
		if (text === undefined) {
			try {
				text = readFileSync(path.join(root, file), 'utf8').split('\n');
			} catch {
				text = [];
			}
			lines.set(file, text);
		}
		return (text[line - 1] ?? '').trim();
	};
	/** @type {Map<string, number>} */
	const occurrences = new Map();
	return sorted.map((finding) => {
		const parts = [finding.code, finding.file ?? '', lineText(finding.file, finding.line)].join(
			'\0',
		);
		const index = occurrences.get(parts) ?? 0;
		occurrences.set(parts, index + 1);
		const id = createHash('sha256').update(`${parts}\0${index}`).digest('hex').slice(0, 16);
		return { id, ...finding };
	});
}

/**
 * @typedef {Object} CodeReport
 * @property {string | null} octaneVersion
 * @property {'package' | 'legacy' | 'none' | null} rulesSource null when code analysis did not run by choice
 * @property {ReportFinding[]} findings setup and code findings together
 * @property {{ name: string, reason: string }[]} skipped
 * @property {string[]} partial
 * @property {string[]} notes
 */

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {CodeReport} report
 */
export function renderCode(ctx, report) {
	const { colors } = ctx.ui;
	const code = report.findings.filter((finding) => finding.source !== 'setup');
	ctx.ui.log('');
	ctx.ui.log(colors.bold('code'));
	if (report.rulesSource !== null) {
		ctx.ui.log(
			`  ${colors.dim(`octane ${report.octaneVersion ?? 'unknown'} · rules: ${report.rulesSource}`)}`,
		);
	}
	for (const note of report.notes) ctx.ui.log(`  ${colors.yellow(`${SYMBOLS.warn} ${note}`)}`);
	for (const { name, reason } of report.skipped) {
		ctx.ui.log(`  ${colors.dim(`${name} skipped: ${reason}`)}`);
	}
	if (report.partial.length > 0) {
		ctx.ui.log(
			`  ${colors.dim(`Checking stopped early in ${report.partial.join(', ')}; fixing its findings can reveal more.`)}`,
		);
	}

	for (const finding of code.slice(0, TEXT_FINDING_LIMIT)) {
		const mark =
			finding.severity === 'error'
				? colors.red(SYMBOLS.fail)
				: finding.severity === 'warning'
					? colors.yellow(SYMBOLS.warn)
					: colors.dim(finding.severity);
		ctx.ui.log(
			`  ${mark} ${finding.file}:${finding.line}:${finding.column}  ${finding.message}${finding.compared === false ? colors.dim(' (not compared)') : ''}`,
		);
		ctx.ui.log(`      ${colors.dim(`${finding.code} · ${finding.severity} · ${finding.docs}`)}`);
		ctx.ui.log(`      ${colors.dim(`fix: ${finding.fix}`)}`);
	}
	if (code.length > TEXT_FINDING_LIMIT) {
		ctx.ui.log(
			colors.dim(
				`  Showing ${TEXT_FINDING_LIMIT} of ${code.length} findings. Run with --json for the rest.`,
			),
		);
	}
	if (code.length === 0 && report.rulesSource !== null && report.rulesSource !== 'none') {
		ctx.ui.log(`  ${colors.green('No code findings.')}`);
	}
}

/**
 * @typedef {Object} ScopeReport
 * @property {'full' | 'changed'} mode
 * @property {string | null} base the commit changes are measured against
 * @property {'merge-base' | 'HEAD' | null} baseKind
 * @property {string[]} changedFiles project-relative
 * @property {import('./score.js').Score | null} before
 * @property {import('./score.js').Score | null} after
 * @property {number | null} difference after minus before
 * @property {string[]} notes
 */

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {ScopeReport} scope
 */
export function renderScope(ctx, scope) {
	const { colors } = ctx.ui;
	if (scope.mode === 'changed' && scope.base !== null) {
		ctx.ui.log('');
		ctx.ui.log(
			colors.dim(
				`scope: changed since ${scope.baseKind} ${scope.base.slice(0, 8)} (${scope.changedFiles.length} file(s))`,
			),
		);
	}
	for (const note of scope.notes) ctx.ui.log(`${colors.yellow(`${SYMBOLS.warn} ${note}`)}`);
	if (scope.before !== null && scope.after !== null && scope.difference !== null) {
		const sign = scope.difference > 0 ? '+' : '';
		ctx.ui.log('');
		ctx.ui.log(
			`${colors.bold('Score')} ${scope.before.value} -> ${colors[scoreColor(scope.after.value)](`${scope.after.value} / 100`)} ${colors.dim(`(${sign}${scope.difference}, score v${scope.after.scoreVersion})`)}`,
		);
	}
}

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {import('./score.js').Score} score
 */
export function renderScore(ctx, score) {
	const { colors } = ctx.ui;
	ctx.ui.log('');
	ctx.ui.log(
		`${colors.bold('Score')} ${colors[scoreColor(score.value)](`${score.value} / 100`)} ${colors.dim(`(score v${score.scoreVersion})`)}`,
	);
}

/**
 * @param {Finding[]} findings
 * @param {Record<string, unknown>} project
 * @param {CodeReport} code
 * @param {ScopeReport} scope
 * @returns {Record<string, unknown>}
 */
export function toJson(findings, project, code, scope) {
	return {
		ok: !hasErrors(code.findings),
		summary: summarize(findings),
		project,
		checks: findings.map(({ check, result, fixed }) => ({
			id: check.id,
			title: check.title,
			category: check.category,
			severity: check.severity,
			status: result.status,
			message: result.message,
			detail: result.detail ?? [],
			fixable: Boolean(check.fix),
			...(fixed
				? { fixed: { changed: fixed.changed, message: fixed.message, files: fixed.files ?? [] } }
				: {}),
		})),
		schemaVersion: SCHEMA_VERSION,
		octaneVersion: code.octaneVersion,
		rulesSource: code.rulesSource,
		findings: code.findings,
		skipped: code.skipped,
		partial: code.partial,
		score: scope.after ?? scoreFindings(code.findings, code.skipped),
		scope,
	};
}
