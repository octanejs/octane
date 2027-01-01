import { describe, expect, it } from 'vitest';
import { renderToPipeableStream, renderToReadableStream, renderToString } from 'octane/server';
import type { StreamOptions } from 'octane/server';
import * as signals from 'octane/signals';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import { createPipeableCollector, deferred, type Deferred } from './_server-stream.js';

// The inline script records what a visitor enters until the client code runs.
const RECORDER = '__octaneEarlySignalControls';
const count = (text: string, part: string) => text.split(part).length - 1;

describe.each([false, true])('a signal-bound control in a later part (dev: %s)', (dev) => {
	/** Each part waits for the gate with its name. */
	function load(content: string) {
		const gates: Record<string, Deferred<string>> = {};
		const server = loadCompiledFixtureSource(
			`import { Suspense, use } from 'octane';
import { signal$ } from 'octane/signals';
export const wait = { for: null };
const draft$ = signal$('');
function Field({ name }) @{ <label>{use(wait.for(name)) as string}<input value={draft$} /></label> }
function Text({ name }) @{ <p>{use(wait.for(name)) as string}</p> }
function Outer({ name, children }) @{ <section>{use(wait.for(name)) as string}{children}</section> }
export function App() @{ <main>${content}</main> }`,
			{
				id: 'late-signal-control.tsrx',
				mode: 'server',
				compileOptions: { dev },
				runtimeModules: { 'octane/signals': signals },
			},
		);
		server['wait'].for = (name: string) => (gates[name] ??= deferred<string>()).promise;
		return { App: server['App'], open: (name: string) => gates[name].resolve(name) };
	}
	const later = (tag: string) => `<Suspense fallback={<i>wait</i>}>${tag}</Suspense>`;

	/** Opens the gates one after the other and returns what each of them sent. */
	async function stream(content: string, order: string[], options?: StreamOptions) {
		const page = load(content);
		const collector = createPipeableCollector();
		const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
		renderToPipeableStream(page.App, {}, options).pipe(collector.destination);
		await settle();
		const parts = [collector.chunks.splice(0).join('')];
		for (const name of order) {
			page.open(name);
			await settle();
			parts.push(collector.chunks.splice(0).join(''));
		}
		await collector.ended;
		return parts;
	}

	it('sends the script once, before the first part that has such a control', async () => {
		const names = ['text', 'first', 'second'];
		const parts = await stream(
			later('<Field name="first" />') +
				later('<Text name="text" />') +
				later('<Field name="second" />'),
			names,
		);
		expect(parts.map((part) => count(part, RECORDER) > 0)).toEqual([false, false, true, false]);
		// The same script records the input and then shows it.
		expect(parts[2].indexOf(RECORDER)).toBeLessThan(parts[2].indexOf('$OCTRC('));
		expect(count(parts[2], '<script')).toBe(count(parts[3], '<script'));
		expect(count(parts.join(''), `g.${RECORDER}||`)).toBe(1);
	});

	it('sends it with the first part that arrives, not the first in the page', async () => {
		const parts = await stream(later('<Field name="first" />') + later('<Field name="second" />'), [
			'second',
			'first',
		]);
		expect(parts.map((part) => count(part, RECORDER) > 0)).toEqual([false, true, false]);
	});

	it('sends it once for a control in a nested part', async () => {
		const parts = await stream(
			later(`<Outer name="outer">${later('<Field name="inner" />')}</Outer>`) +
				later('<Field name="last" />'),
			['outer', 'inner', 'last'],
		);
		expect(parts.map((part) => count(part, RECORDER) > 0)).toEqual([false, false, true, false]);
	});

	it('does not repeat the script of the first part', async () => {
		const parts = await stream(`<input value={draft$} />${later('<Field name="later" />')}`, [
			'later',
		]);
		expect(parts.map((part) => count(part, RECORDER) > 0)).toEqual([true, false]);
	});

	it('gives the script the nonce, and leaves it out for a host that has sent its own', async () => {
		const content = later('<Field name="later" />');
		const [, part] = await stream(content, ['later'], { nonce: 'n"1' });
		expect(part).toMatch(
			/<script data-octane-stream nonce="n&quot;1">\(function\(g\).*\$OCTRC\("[^"]+"\)<\/script>$/,
		);
		const external = await stream(content, ['later'], { earlySignalBootstrap: 'external' });
		expect(external.join('')).toContain('data-octane-signal-control');
		expect(external.join('')).not.toContain(RECORDER);
	});

	it('sends it from a web stream too', async () => {
		const page = load(later('<Field name="later" />'));
		const reader = (await renderToReadableStream(page.App, {})).getReader();
		const decoder = new TextDecoder();
		const shell = decoder.decode((await reader.read()).value);
		page.open('later');
		let rest = '';
		for (let part = await reader.read(); !part.done; part = await reader.read())
			rest += decoder.decode(part.value);
		expect(shell).not.toContain(RECORDER);
		expect(count(rest, `g.${RECORDER}||`)).toBe(1);
	});

	it('adds nothing to a page without such a control', async () => {
		const parts = await stream(later('<Text name="text" />'), ['text']);
		expect(parts.join('')).not.toContain(RECORDER);
		expect(renderToString(load('<p>{draft$}</p>').App, {}).html).not.toContain(RECORDER);
	});
});
