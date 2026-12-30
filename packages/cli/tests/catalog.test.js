import { afterEach, describe, expect, it } from 'vitest';
import { parseErrorReference, parseStrongReference } from '../src/commands/explain.js';
import { BINDINGS, resolveBinding } from '../src/data/index.js';
import { createFixture, runCli } from './helpers/fixture.js';

/** @type {{ cleanup: () => void }[]} */
const fixtures = [];

function fixture() {
	const created = createFixture({ 'package.json': { name: 'app' }, 'pnpm-lock.yaml': '' });
	fixtures.push(created);
	return created;
}

afterEach(() => {
	while (fixtures.length > 0) fixtures.pop()?.cleanup();
});

const noExec = { which: () => null, run: async () => ({ code: 0, stdout: '', stderr: '' }) };

describe('the shipped catalog', () => {
	it('resolves a binding by its own name and by the React package it ports', () => {
		expect(resolveBinding('@octanejs/zustand')).toMatchObject({ via: 'binding' });
		expect(resolveBinding('zustand')?.binding.name).toBe('@octanejs/zustand');
		expect(resolveBinding('@tanstack/react-query')?.binding.name).toBe('@octanejs/tanstack-query');
		expect(resolveBinding('react-textarea-autosize')?.binding.name).toBe(
			'@octanejs/textarea-autosize',
		);
		expect(resolveBinding('react-syntax-highlighter')?.binding.name).toBe(
			'@octanejs/syntax-highlighter',
		);
		expect(resolveBinding('react-select')?.binding.name).toBe('@octanejs/select');
	});

	it('gives every binding a category and an upstream or an explicit absence', () => {
		expect(BINDINGS.length).toBeGreaterThan(0);
		for (const binding of BINDINGS) {
			expect(binding.category, binding.name).not.toBe('Uncategorized');
			expect(binding.surface, binding.name).not.toBe('');
		}
	});
});

describe('octane bindings', () => {
	it('lists every binding when unfiltered', async () => {
		const result = await runCli(['bindings', '--json'], { exec: noExec });
		expect(result.json().bindings).toHaveLength(BINDINGS.length);
	});

	it('filters by upstream package name', async () => {
		const result = await runCli(['bindings', 'zustand', '--json'], { exec: noExec });
		expect(result.json().bindings.map((/** @type {any} */ b) => b.name)).toContain(
			'@octanejs/zustand',
		);
	});

	it('reports an empty result rather than failing', async () => {
		const result = await runCli(['bindings', 'definitely-not-a-binding', '--json'], {
			exec: noExec,
		});
		expect(result.json().bindings).toEqual([]);
		expect(result.exitCode).toBe(0);
	});
});

describe('octane explain', () => {
	it('finds the code in a bare number, a URL, or a pasted production message', () => {
		expect(parseErrorReference('3')).toMatchObject({ code: '3', args: [] });
		expect(parseErrorReference('#3')).toMatchObject({ code: '3' });
		expect(parseErrorReference('https://octanejs.dev/errors/12')).toMatchObject({ code: '12' });
		expect(parseErrorReference('no code here')).toBe(null);
	});

	it('rebuilds the full message from a minified production error', async () => {
		// A production build hides the message and its arguments behind a URL;
		// recovering both is the point of the command.
		const pasted =
			'Minified Octane error #3; visit https://octanejs.dev/errors/3?args[]=%7Bfoo%3A%201%7D ' +
			'for the full message or use a development build';

		const report = (await runCli(['explain', pasted, '--json'], { exec: noExec })).json();

		expect(report.code).toBe(3);
		expect(report.args).toEqual(['{foo: 1}']);
		expect(report.message).toContain('{foo: 1}');
		expect(report.message).not.toContain('%s');
		expect(report.url).toBe('https://octanejs.dev/errors/3');
	});

	it('explains equivalent URL query encodings and pasted messages', async () => {
		const raw = 'https://octanejs.dev/errors/3?args[]=%7Bfoo%3A%201%7D&ignored=x&args[]=a%2Bb%20c';
		const normalized = new URL(raw);
		normalized.searchParams.sort();
		const report = await runCli(['explain', raw, '--json'], { exec: noExec });
		const plain = await runCli(['explain', raw], { exec: noExec });
		expect(report.exitCode).toBe(0);
		expect(report.json().args).toEqual(['{foo: 1}', 'a+b c']);
		expect(report.json().message).toContain('(found: {foo: 1})');
		expect(plain.stdout).toContain(report.json().message);

		for (const input of [
			normalized.href,
			raw.replace('/3?', '/3/?'),
			normalized.href.replace('/3?', '/3/?'),
			raw.replaceAll('args[]', '%61rgs%5b%5D'),
			raw.replaceAll('%20', '+'),
			'Minified Octane error #3; visit ' + normalized.href + ' for the full message',
		]) {
			expect(await runCli(['explain', input, '--json'], { exec: noExec })).toMatchObject({
				exitCode: 0,
				stdout: report.stdout,
			});
			expect(await runCli(['explain', input], { exec: noExec })).toMatchObject({
				exitCode: 0,
				stdout: plain.stdout,
			});
		}
	});

	it('only treats matching query keys as error arguments', async () => {
		const url =
			'https://octanejs.dev/errors/3?xargs[]=ignored&ignored=?args[]=nested&args%5b%5d=%ZZ&args[]=a=b#args[]=fragment';
		const report = (await runCli(['explain', url, '--json'], { exec: noExec })).json();

		expect(report.args).toEqual(['%ZZ', 'a=b']);
		expect(report.message).toContain('(found: %ZZ)');
	});

	it('fails clearly on an unknown code', async () => {
		const result = await runCli(['explain', '4242'], { exec: noExec });
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toMatch(/Unknown Octane error code 4242/);
	});
	it('finds a Strong code in a full code, a short code, a compile error, or its docs link', () => {
		const code = 'OCTANE_STRONG_RENDER_REF_READ';
		expect(parseStrongReference(code)).toBe(code);
		expect(parseStrongReference('render_ref_read')).toBe(code);
		expect(
			parseStrongReference(
				`src/App.tsrx:4:7: [${code}] Strong mode does not allow reading useRef.current during render.`,
			),
		).toBe(code);
		expect(
			parseStrongReference('https://octanejs.dev/docs/strong-mode#octane-strong-render-ref-read'),
		).toBe(code);
		expect(parseStrongReference('3')).toBe(null);
	});

	it('explains a Strong diagnostic with its replacement and migration recipes', async () => {
		const report = (
			await runCli(['explain', 'OCTANE_STRONG_RENDER_REF_WRITE', '--json'], { exec: noExec })
		).json();

		expect(report.code).toBe('OCTANE_STRONG_RENDER_REF_WRITE');
		expect(report.replacement).toContain('useLazyRef');
		expect(report.url).toBe('https://octanejs.dev/docs/strong-mode#octane-strong-render-ref-write');
		expect(report.recipes.map((/** @type {{ id: string }} */ recipe) => recipe.id)).toEqual([
			'lazy-ref',
			'latest-ref',
		]);
	});

	it('fails clearly on an unknown Strong code', async () => {
		const result = await runCli(['explain', 'OCTANE_STRONG_NOT_A_RULE'], { exec: noExec });
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toMatch(/Unknown Strong diagnostic OCTANE_STRONG_NOT_A_RULE/);
	});
});

describe('octane add', () => {
	it('maps a React package to its binding and reports the divergences', async () => {
		const { root } = fixture();
		const report = (
			await runCli(['add', 'react-hook-form', '--cwd', root, '--no-install', '--json'], {
				exec: noExec,
			})
		).json();

		expect(report.ok).toBe(true);
		expect(report.resolved[0]).toMatchObject({
			requested: 'react-hook-form',
			binding: '@octanejs/hook-form',
			via: 'react-package',
		});
		expect(report.resolved[0].divergences.length).toBeGreaterThan(0);
	});

	it('says so when nothing ports the package, and suggests near names', async () => {
		const { root } = fixture();
		const result = await runCli(
			['add', 'react-resizable', '--cwd', root, '--no-install', '--json'],
			{ exec: noExec },
		);

		expect(result.exitCode).toBe(1);
		expect(result.json().unavailable[0]).toMatchObject({
			requested: 'react-resizable',
			suggestions: expect.arrayContaining(['@octanejs/resizable-panels']),
		});
	});

	it('installs through the project package manager', async () => {
		const { root } = fixture();
		/** @type {{ file: string, args: string[] }[]} */
		const calls = [];
		const exec = {
			which: () => null,
			run: async (/** @type {string} */ file, /** @type {string[]} */ args) => {
				calls.push({ file, args });
				return { code: 0, stdout: '', stderr: '' };
			},
		};

		await runCli(['add', 'zustand', '--cwd', root, '--json'], { exec });

		expect(calls).toEqual([{ file: 'pnpm', args: ['add', '@octanejs/zustand'] }]);
	});

	it('does not reinstall a binding the project already declares', async () => {
		const { root, write } = fixture();
		write('package.json', { name: 'app', dependencies: { '@octanejs/zustand': '^0.1.16' } });

		const result = await runCli(['add', 'zustand', '--cwd', root, '--json'], { exec: noExec });
		expect(result.json().installed).toEqual([]);
	});
});
