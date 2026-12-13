import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { scoreFindings } from './score.js';
import { isWholeProject } from './code.js';
import { SEVERITY_ORDER } from './report.js';

/**
 * @typedef {Object} Change
 * @property {string} absolute path under the project root
 * @property {string} file project-relative, `/`-separated
 * @property {string | null} before the path to read at the base, relative to the git
 *   root; null for a file the base does not have
 */

/**
 * @typedef {Object} Changes
 * @property {string} gitRoot
 * @property {string} base a commit
 * @property {'merge-base' | 'HEAD'} baseKind
 * @property {Change[]} files
 */

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<string | null>} stdout, or null when git failed
 */
async function git(ctx, cwd, args) {
	const result = await ctx.exec.run('git', ['-c', 'core.quotepath=off', ...args], { cwd });
	return result.code === 0 ? result.stdout : null;
}

/**
 * The files the working tree changed against its base: the merge base with the
 * remote default branch, else `HEAD`. Deleted files and files outside the
 * project root drop out, and a renamed file keeps its old path to compare with.
 *
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {string} root
 * @returns {Promise<Changes | { unavailable: string }>}
 */
export async function resolveChanges(ctx, root) {
	const notRepo = {
		unavailable: 'The project is not in a git work tree, so the full project was checked.',
	};
	if (!ctx.exec.which('git')) return notRepo;
	const top = await git(ctx, root, ['rev-parse', '--show-toplevel']);
	if (top === null) return notRepo;
	const gitRoot = top.trim();
	const head = await git(ctx, gitRoot, ['rev-parse', '--verify', 'HEAD']);
	if (head === null) {
		return {
			unavailable:
				'The repository has no commits to compare against, so the full project was checked.',
		};
	}

	let base = head.trim();
	let baseKind = /** @type {'merge-base' | 'HEAD'} */ ('HEAD');
	const remoteHead = (
		await git(ctx, gitRoot, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
	)?.trim();
	if (remoteHead) {
		const merge = (await git(ctx, gitRoot, ['merge-base', 'HEAD', remoteHead]))?.trim();
		if (merge) {
			base = merge;
			baseKind = 'merge-base';
		}
	}

	/** @type {Map<string, string | null>} new path -> old path */
	const changed = new Map();
	const diff = await git(ctx, gitRoot, ['diff', '--name-status', '-z', '-M', base]);
	if (diff === null) {
		return {
			unavailable: 'git could not list the changed files, so the full project was checked.',
		};
	}
	const fields = diff.split('\0');
	for (let i = 0; i < fields.length && fields[i] !== '';) {
		const status = fields[i++];
		if (status.startsWith('R') || status.startsWith('C')) {
			const old = fields[i++];
			const next = fields[i++];
			changed.set(next, status.startsWith('R') ? old : null);
		} else {
			const file = fields[i++];
			if (!status.startsWith('D')) changed.set(file, status === 'A' ? null : file);
		}
	}
	const untracked = await git(ctx, gitRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
	for (const file of (untracked ?? '').split('\0')) if (file !== '') changed.set(file, null);

	const realRoot = realpathSync(root);
	/** @type {Change[]} */
	const files = [];
	for (const [file, before] of changed) {
		const relative = path.relative(realRoot, path.join(gitRoot, file));
		if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
		files.push({
			absolute: path.join(root, relative),
			file: relative.split(path.sep).join('/'),
			before,
		});
	}
	files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	return { gitRoot, base, baseKind, files };
}

/**
 * A file as it was at the base, or null when the base did not have it.
 *
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {Changes} changes
 * @param {Change} change
 * @returns {Promise<string | null>}
 */
export async function readAtBase(ctx, changes, change) {
	if (change.before === null) return null;
	return git(ctx, changes.gitRoot, ['show', `${changes.base}:${change.before}`]);
}

/** @param {string} text */
const linesOf = (text) => text.split('\n').map((line) => line.trim());

/**
 * Fingerprints a module's findings as the report's ids do: code, file, trimmed
 * source line, and occurrence among findings alike in those.
 *
 * @param {import('./code.js').CodeFinding[]} findings
 * @param {(file: string) => string[]} lines
 * @returns {Map<import('./code.js').CodeFinding, string>}
 */
function fingerprints(findings, lines) {
	/** @type {Map<string, number>} */
	const seen = new Map();
	/** @type {Map<import('./code.js').CodeFinding, string>} */
	const result = new Map();
	const ordered = [...findings].sort((a, b) => a.line - b.line || a.column - b.column);
	for (const finding of ordered) {
		const key = [finding.code, finding.file, lines(finding.file)[finding.line - 1] ?? ''].join(
			'\0',
		);
		const index = seen.get(key) ?? 0;
		seen.set(key, index + 1);
		result.set(finding, `${key}\0${index}`);
	}
	return result;
}

/**
 * Whole-project findings, every one wherever it falls, reported as it stands: a
 * change can break a project-wide contract in a file it never touched, such as
 * the Strong baseline after a listed module is deleted.
 *
 * @param {import('./code.js').CodeFinding[]} findings
 */
export const uncompared = (findings) =>
	findings.filter(isWholeProject).map((finding) => ({ ...finding, compared: false }));

/**
 * Compare the current findings in changed files with the base's.
 *
 * Introduced: no base finding has the same fingerprint, or the one that does is
 * of lower severity. A deprecation is introduced when its line text now occurs
 * more often in the file than at the base. Whole-project findings are reported
 * as they are (`uncompared`) and count in both scores.
 *
 * @param {{ root: string, changed: Set<string>, current: import('./code.js').CodeFinding[],
 *   base: import('./code.js').CodeFinding[], baseSources: Map<string, string>,
 *   setup: { severity: string, code: string, category: string }[],
 *   skipped: { name: string, reason: string }[] }} options
 */
export function compareScope({ root, changed, current, base, baseSources, setup, skipped }) {
	/** @param {(file: string) => string} text */
	const lineReader = (text) => {
		/** @type {Map<string, string[]>} */
		const cache = new Map();
		return (/** @type {string} */ file) => {
			let lines = cache.get(file);
			if (!lines) cache.set(file, (lines = linesOf(text(file))));
			return lines;
		};
	};
	const currentLines = lineReader((file) => readCurrent(root, file));
	const baseLines = lineReader((file) => baseSources.get(file) ?? '');

	const whole = uncompared(current);
	const modular = current.filter(
		(finding) => changed.has(finding.file) && !isWholeProject(finding),
	);
	const deprecations = modular.filter((finding) => finding.source === 'deprecation');
	const compiled = modular.filter((finding) => finding.source !== 'deprecation');

	const baseKeys = fingerprints(base, baseLines);
	/** @type {Map<string, number>} */
	const baseSeverity = new Map();
	for (const [finding, key] of baseKeys) baseSeverity.set(key, SEVERITY_ORDER[finding.severity]);
	const currentKeys = fingerprints(compiled, currentLines);

	const introducedCompiled = compiled.filter((finding) => {
		const before = baseSeverity.get(/** @type {string} */ (currentKeys.get(finding)));
		return before === undefined || before > SEVERITY_ORDER[finding.severity];
	});
	const existing = (/** @type {import('./code.js').CodeFinding} */ finding) => {
		const lines = currentLines(finding.file);
		const text = lines[finding.line - 1] ?? '';
		const atBase = baseLines(finding.file).filter((line) => line === text).length;
		return lines.slice(0, finding.line - 1).filter((line) => line === text).length < atBase;
	};
	const introducedDeprecations = deprecations.filter((finding) => !existing(finding));
	const keptDeprecations = deprecations.filter(existing);

	return {
		reported: [
			...[...introducedCompiled, ...introducedDeprecations].map((finding) => ({
				...finding,
				compared: true,
			})),
			...whole,
		],
		before: scoreFindings([...setup, ...base, ...keptDeprecations, ...whole], skipped),
		after: scoreFindings([...setup, ...modular, ...whole], skipped),
	};
}

/**
 * @param {string} root
 * @param {string} file
 * @returns {string}
 */
function readCurrent(root, file) {
	try {
		return readFileSync(path.join(root, file), 'utf8');
	} catch {
		return '';
	}
}
