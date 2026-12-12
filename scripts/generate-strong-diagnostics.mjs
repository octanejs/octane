// Render the Strong and compiler diagnostic catalogs into every place that
// documents them.
//
// packages/octane/src/compiler/strong-diagnostics.js and compiler-diagnostics.js
// are the sources. This script also writes the compiler diagnostics page and its
// llms.txt region. For the Strong catalog it writes generated regions into the website's Strong mode page,
// docs/strong-compiler-checks.md, and llms.txt, and a JSON copy for the MCP
// server, which cannot import the compiler at runtime. The CLI snapshot is
// written by scripts/generate-cli-data.mjs from the same module.
//
// Regenerate with `pnpm strong:diagnostics`; CI runs `pnpm strong:diagnostics:check`.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import {
	STRONG_DIAGNOSTICS,
	STRONG_DIAGNOSTIC_SECTIONS,
	STRONG_RECIPES,
} from '../packages/octane/src/compiler/strong-diagnostics.js';
import {
	COMPILER_DIAGNOSTICS,
	COMPILER_DIAGNOSTIC_SECTIONS,
} from '../packages/octane/src/compiler/compiler-diagnostics.js';
import {
	COMPILER_DOCS_URL,
	STRONG_DOCS_URL,
	strongDocsUrl,
} from '../packages/octane/src/compiler/docs-url.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = 'packages/octane/src/compiler/strong-diagnostics.js';
const COMPILER_SOURCE = 'packages/octane/src/compiler/compiler-diagnostics.js';
const COMMAND = 'pnpm strong:diagnostics';

export const OUTPUTS = {
	page: 'website/src/content/docs/strong-mode.mdx',
	compilerPage: 'website/src/content/docs/compiler-diagnostics.mdx',
	checks: 'docs/strong-compiler-checks.md',
	llms: 'website/public/llms.txt',
	mcp: 'packages/octane-mcp-server/src/strong-diagnostics.json',
};

function fail(message) {
	throw new Error(`Invalid Strong diagnostic catalog (${SOURCE}): ${message}`);
}

const CATEGORIES = ['Security', 'Bugs', 'Performance', 'Accessibility', 'Maintainability'];

export function validateCatalog() {
	const sections = new Set(STRONG_DIAGNOSTIC_SECTIONS.map((section) => section.id));
	const codes = new Set();
	for (const entry of STRONG_DIAGNOSTICS) {
		if (!/^OCTANE_[A-Z0-9_]+$/.test(entry.code)) fail(`malformed code ${entry.code}.`);
		if (codes.has(entry.code)) fail(`${entry.code} is listed twice.`);
		codes.add(entry.code);
		if (!sections.has(entry.section)) fail(`${entry.code} has unknown section ${entry.section}.`);
		if (entry.severity !== 'error' && entry.severity !== 'hint') {
			fail(`${entry.code} severity must be "error" or "hint".`);
		}
		if (!CATEGORIES.includes(entry.category)) fail(`${entry.code} needs a category.`);
		const classes = entry.section === 'data' ? [undefined] : ['advisory', 'opt-in-only'];
		if (!classes.includes(entry.doctor)) fail(`${entry.code} has the wrong doctor class.`);
		for (const field of ['detects', 'replacement']) {
			if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
				fail(`${entry.code} needs ${field}.`);
			}
			assertPortableMarkdown(entry[field], `${entry.code}.${field}`);
		}
	}
	validateCompilerCatalog(codes);
	const recipes = new Set();
	for (const recipe of STRONG_RECIPES) {
		if (!/^[a-z][a-z-]*$/.test(recipe.id)) fail(`malformed recipe id ${recipe.id}.`);
		if (recipes.has(recipe.id)) fail(`recipe ${recipe.id} is listed twice.`);
		recipes.add(recipe.id);
		if (recipe.codes.length === 0) fail(`recipe ${recipe.id} names no codes.`);
		for (const code of recipe.codes) {
			if (!codes.has(code)) fail(`recipe ${recipe.id} names unknown code ${code}.`);
		}
		for (const field of ['title', 'react', 'strong', 'before', 'after', 'note']) {
			if (typeof recipe[field] !== 'string' || recipe[field].trim() === '') {
				fail(`recipe ${recipe.id} needs ${field}.`);
			}
		}
		assertPortableMarkdown(recipe.note, `recipe ${recipe.id}.note`);
		assertPortableMarkdown(recipe.title, `recipe ${recipe.id}.title`);
	}
}

function validateCompilerCatalog(strongCodes) {
	const failCompiler = (message) => {
		throw new Error(`Invalid compiler diagnostic catalog (${COMPILER_SOURCE}): ${message}`);
	};
	const sections = new Set(COMPILER_DIAGNOSTIC_SECTIONS.map((section) => section.id));
	const codes = new Set();
	for (const entry of COMPILER_DIAGNOSTICS) {
		if (!/^OCTANE_[A-Z0-9_]+$/.test(entry.code)) failCompiler(`malformed code ${entry.code}.`);
		if (codes.has(entry.code)) failCompiler(`${entry.code} is listed twice.`);
		if (strongCodes.has(entry.code)) failCompiler(`${entry.code} is also a Strong code.`);
		codes.add(entry.code);
		if (!sections.has(entry.section)) {
			failCompiler(`${entry.code} has unknown section ${entry.section}.`);
		}
		if (!['error', 'warning', 'hint'].includes(entry.severity)) {
			failCompiler(`${entry.code} severity must be "error", "warning", or "hint".`);
		}
		if (!CATEGORIES.includes(entry.category)) failCompiler(`${entry.code} needs a category.`);
		for (const field of ['detects', 'replacement']) {
			if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
				failCompiler(`${entry.code} needs ${field}.`);
			}
			assertPortableMarkdown(entry[field], `${entry.code}.${field}`);
		}
	}
}

// The same prose lands in MDX, a Markdown table, and plain text. Outside code
// spans, MDX would read braces and angle brackets as JSX and a table would
// read a pipe as a cell boundary, so the catalog keeps them inside backticks.
function assertPortableMarkdown(text, where) {
	const prose = text.replace(/`[^`]*`/g, '');
	if (/[{}<>|]/.test(prose)) {
		fail(`${where} has {, }, <, >, or | outside a code span.`);
	}
}

const anchor = (code) => code.toLowerCase().replaceAll('_', '-');
const bySection = (id) => STRONG_DIAGNOSTICS.filter((entry) => entry.section === id);
const withDirective = (source) => `"use strong";\n${source}`;

function region(text, start, end, body, file) {
	const from = text.indexOf(start);
	const to = text.indexOf(end);
	if (from === -1 || to === -1 || to < from) {
		throw new Error(`${file} is missing the generated region ${start} … ${end}.`);
	}
	return `${text.slice(0, from + start.length)}\n${body}\n${text.slice(to)}`;
}

function checksTable(section) {
	const rows = bySection(section.id).map(
		(entry) =>
			`| [\`${entry.code}\`](${strongDocsUrl(entry.code)}) | ${entry.category} | ${entry.doctor ?? 'n/a'} | ${entry.detects} | ${entry.replacement} |`,
	);
	return [
		'| Diagnostic | Category | Doctor | What it detects | Replacement |',
		'| --- | --- | --- | --- | --- |',
		...rows,
	].join('\n');
}

function renderChecks(text) {
	for (const section of STRONG_DIAGNOSTIC_SECTIONS) {
		text = region(
			text,
			`<!-- strong-diagnostics:${section.id}:start (generated by \`${COMMAND}\` from ${SOURCE}) -->`,
			`<!-- strong-diagnostics:${section.id}:end -->`,
			checksTable(section),
			OUTPUTS.checks,
		);
	}
	return text;
}

function renderRecipesMdx() {
	const parts = [];
	for (const recipe of STRONG_RECIPES) {
		parts.push(
			`<h3 id="recipe-${recipe.id}">${recipe.title}</h3>`,
			'',
			`React: \`${recipe.react}\``,
			'',
			`Strong: \`${recipe.strong}\``,
			'',
			`Reports ${recipe.codes.map((code) => `[\`${code}\`](#${anchor(code)})`).join(' and ')}.`,
			'',
			'```tsrx',
			withDirective(recipe.before).trimEnd(),
			'```',
			'',
			'```tsrx',
			withDirective(recipe.after).trimEnd(),
			'```',
			'',
			recipe.note,
			'',
		);
	}
	return parts.join('\n');
}

function renderReferenceMdx() {
	const parts = [];
	for (const section of STRONG_DIAGNOSTIC_SECTIONS) {
		parts.push(`<h3 id="diagnostics-${section.id}">${section.title}</h3>`, '');
		for (const entry of bySection(section.id)) {
			parts.push(
				`<h4 id="${anchor(entry.code)}">`,
				`\t<code>${entry.code}</code>`,
				'</h4>',
				'',
				`${entry.severity === 'hint' ? '**Hint.** ' : ''}${entry.detects}`,
				'',
				`**Replacement.** ${entry.replacement}`,
				'',
				`**Category.** ${entry.category}.${entry.doctor ? ` **Doctor.** ${entry.doctor}.` : ''}`,
				'',
			);
		}
	}
	return parts.join('\n');
}

function renderPage(text) {
	text = region(
		text,
		`{/* strong-diagnostics:recipes:start (generated by \`${COMMAND}\` from ${SOURCE}) */}`,
		'{/* strong-diagnostics:recipes:end */}',
		`\n${renderRecipesMdx()}`,
		OUTPUTS.page,
	);
	return region(
		text,
		`{/* strong-diagnostics:reference:start (generated by \`${COMMAND}\` from ${SOURCE}) */}`,
		'{/* strong-diagnostics:reference:end */}',
		`\n${renderReferenceMdx()}`,
		OUTPUTS.page,
	);
}

const compilerBySection = (id) => COMPILER_DIAGNOSTICS.filter((entry) => entry.section === id);

function renderCompilerReferenceMdx() {
	const parts = [];
	for (const section of COMPILER_DIAGNOSTIC_SECTIONS) {
		parts.push(`<h3 id="diagnostics-${section.id}">${section.title}</h3>`, '');
		for (const entry of compilerBySection(section.id)) {
			parts.push(
				`<h4 id="${anchor(entry.code)}">`,
				`\t<code>${entry.code}</code>`,
				'</h4>',
				'',
				entry.detects,
				'',
				`**Fix.** ${entry.replacement}`,
				'',
				`**Severity.** ${entry.severity}. **Category.** ${entry.category}.`,
				'',
			);
		}
	}
	return parts.join('\n');
}

function renderCompilerPage(text) {
	return region(
		text,
		`{/* compiler-diagnostics:reference:start (generated by \`${COMMAND}\` from ${COMPILER_SOURCE}) */}`,
		'{/* compiler-diagnostics:reference:end */}',
		`\n${renderCompilerReferenceMdx()}`,
		OUTPUTS.compilerPage,
	);
}

function renderCompilerLlms(text) {
	const lines = ['Every other compiler and CLI diagnostic and its fix:', ''];
	for (const section of COMPILER_DIAGNOSTIC_SECTIONS) {
		lines.push(`${section.title}:`, '');
		for (const entry of compilerBySection(section.id)) {
			lines.push(`- \`${entry.code}\`: ${entry.replacement}`);
		}
		lines.push('');
	}
	lines.push(`Each code is documented at ${COMPILER_DOCS_URL}#<code-in-kebab-case>.`);
	return region(
		text,
		`<!-- compiler-diagnostics:llms:start (generated by \`${COMMAND}\` from ${COMPILER_SOURCE}) -->`,
		'<!-- compiler-diagnostics:llms:end -->',
		`\n${lines.join('\n')}\n`,
		OUTPUTS.llms,
	);
}

function renderLlms(text) {
	return renderCompilerLlms(renderStrongLlms(text));
}

function renderStrongLlms(text) {
	const lines = ['Migration recipes, React idiom → Strong replacement:', ''];
	for (const recipe of STRONG_RECIPES) {
		lines.push(`- ${recipe.title}: \`${recipe.react}\` → \`${recipe.strong}\``);
	}
	lines.push('', 'Every Strong diagnostic and its replacement:', '');
	for (const section of STRONG_DIAGNOSTIC_SECTIONS) {
		lines.push(`${section.title}:`, '');
		for (const entry of bySection(section.id)) {
			lines.push(
				`- \`${entry.code}\`${entry.severity === 'hint' ? ' (hint)' : ''}: ${entry.replacement}`,
			);
		}
		lines.push('');
	}
	lines.push(`Each code is documented at ${STRONG_DOCS_URL}#<code-in-kebab-case>.`);
	return region(
		text,
		`<!-- strong-diagnostics:llms:start (generated by \`${COMMAND}\` from ${SOURCE}) -->`,
		'<!-- strong-diagnostics:llms:end -->',
		`\n${lines.join('\n')}\n`,
		OUTPUTS.llms,
	);
}

function renderMcp() {
	return JSON.stringify({
		$comment: `Generated by \`${COMMAND}\` from ${SOURCE}. Do not edit.`,
		docsUrl: STRONG_DOCS_URL,
		sections: STRONG_DIAGNOSTIC_SECTIONS,
		diagnostics: STRONG_DIAGNOSTICS.map((entry) => ({ ...entry, url: strongDocsUrl(entry.code) })),
		recipes: STRONG_RECIPES.map((recipe) => ({
			...recipe,
			before: withDirective(recipe.before),
			after: withDirective(recipe.after),
		})),
	});
}

const RENDERERS = {
	page: renderPage,
	compilerPage: renderCompilerPage,
	checks: renderChecks,
	llms: renderLlms,
	mcp: renderMcp,
};

/**
 * Formats like `pnpm format` would, so `format:check` and `--check` agree.
 * Markdown and llms.txt are hand-authored and outside Prettier's reach.
 */
async function formatted(file, text) {
	if (file.endsWith('.md') || file.endsWith('.txt')) return text;
	const absolute = path.join(REPO, file);
	return format(text, { ...(await resolveConfig(absolute)), filepath: absolute });
}

async function main() {
	validateCatalog();
	const check = process.argv.includes('--check');
	const stale = [];
	for (const [key, file] of Object.entries(OUTPUTS)) {
		const absolute = path.join(REPO, file);
		let current = '';
		try {
			current = readFileSync(absolute, 'utf8');
		} catch {
			if (key !== 'mcp') throw new Error(`${file} does not exist.`);
		}
		const next = await formatted(file, RENDERERS[key](current));
		if (next === current) continue;
		if (check) stale.push(file);
		else writeFileSync(absolute, next);
	}
	if (stale.length > 0) {
		console.error(`Out of date: ${stale.join(', ')}. Run \`${COMMAND}\`.`);
		process.exit(1);
	}
	console.log(
		check
			? 'Diagnostic documentation is up to date.'
			: `Rendered ${STRONG_DIAGNOSTICS.length} Strong diagnostics, ${STRONG_RECIPES.length} recipes, and ${COMPILER_DIAGNOSTICS.length} compiler diagnostics.`,
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
