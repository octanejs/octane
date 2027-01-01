import { afterEach, describe, expect, it } from 'vitest';
import { hydrateRoot } from 'octane';
import { prerender } from 'octane/static';
import { act } from './_helpers.js';
import { loadServerFixture } from './_server-fixture.js';
import {
	activateStreamedMarkup,
	collectPipeableStream,
	collectReadableStream,
	deferred,
	resetStreamRuntimeGlobals,
	type Deferred,
} from './_server-stream.js';
import * as client from './_fixtures/streamed-returned-fragment.tsrx';

const server = loadServerFixture<typeof client>(
	'packages/octane/tests/_fixtures/streamed-returned-fragment.tsrx',
	{ compileOptions: { dev: process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod', hmr: false } },
);

const transports = { collectPipeableStream, collectReadableStream };
type Transport = keyof typeof transports;
type Page = Exclude<keyof typeof client, 'OtherFragment'>;

const texts: Record<string, string> = { a: 'apple', b: 'bread', c: 'cheese', d: 'dates' };

/** Data that arrives in the reverse order of the requests, one part at a time. */
function lateData(fresh = false) {
	const parts = new Map<string, Deferred<string>>();
	const arrived: string[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	const next = () => {
		timer = undefined;
		const id = [...parts.keys()].filter((part) => !arrived.includes(part)).at(-1);
		if (id === undefined) return;
		arrived.push(id);
		parts.get(id)!.resolve(texts[id]);
		timer = setTimeout(next);
	};
	const load = (id: string) => {
		let part = parts.get(id);
		if (part === undefined) parts.set(id, (part = deferred<string>()));
		timer ??= setTimeout(next);
		return fresh ? part.promise.then((text) => text) : part.promise;
	};
	return { load, arrived };
}

const cached = new Map<string, Promise<string>>();
const loadInBrowser = (id: string) => {
	let text = cached.get(id);
	if (text === undefined) cached.set(id, (text = Promise.resolve(texts[id])));
	return text;
};

const containers: HTMLElement[] = [];
afterEach(() => {
	for (const container of containers.splice(0)) container.remove();
	resetStreamRuntimeGlobals();
});

function open(html: string): HTMLElement {
	const container = document.createElement('div');
	container.innerHTML = html;
	document.body.append(container);
	containers.push(container);
	activateStreamedMarkup(container);
	return container;
}

const late = (container: HTMLElement) =>
	[...container.querySelectorAll('.late, .caught')].map((element) => element.textContent);

// Head tags may move to the document's head.
const elements = (container: HTMLElement) => [
	...container.querySelectorAll(':not(title, meta, script, template)'),
];

const pages: Array<[Page, string[]]> = [
	['HeadTag', ['a: apple']],
	['Directive', ['a: apple']],
	['InDirectives', ['a: apple', 'b: bread', 'c: cheese', 'd: dates']],
	['Nested', ['a: apple', 'b: bread']],
	['Rows', ['a: apple', 'b: bread', 'c: cheese', 'd: dates']],
	['Layouts', ['c: cheese', 'b: bread', 'a: apple']],
	['Caught', ['Sold out']],
	['ReadsInFragment', ['a: apple', 'b: bread']],
];

describe('late parts of a component that returns a fragment', () => {
	describe.each(Object.keys(transports) as Transport[])('%s', (transport) => {
		it.each(pages)('streams the late parts of %s', async (page, expected) => {
			const { load } = lateData();
			const { html, chunks, errors } = await transports[transport](server[page], { load });
			const container = open(html);

			expect(errors).toEqual([]);
			expect(late(container)).toEqual(expected);
			expect(container.textContent).not.toContain('Loading');
			// The page itself did not wait for the data.
			expect(chunks[0]).toContain('Loading');
			expect(chunks[0]).not.toContain(expected[0]);
		});
	});

	it.each(pages.filter(([page]) => page !== 'Caught'))(
		'keeps the late parts of %s when the page hydrates',
		async (page, expected) => {
			const { html } = await collectReadableStream(server[page], { load: lateData().load });
			const container = open(html);
			const before = elements(container);
			const inputs = [...container.querySelectorAll('input')];
			inputs.forEach((input, index) => (input.value = `typed ${index}`));
			inputs.at(-1)?.focus();
			const focused = document.activeElement;
			const ids = inputs.map((input) => input.id);

			const recovered: unknown[] = [];
			let root!: ReturnType<typeof hydrateRoot>;
			await act(() => {
				root = hydrateRoot(
					container,
					client[page],
					{ load: loadInBrowser },
					{ onRecoverableError: (error) => void recovered.push(error) },
				);
			});

			expect(recovered).toEqual([]);
			const after = elements(container);
			expect(after.length).toBe(before.length);
			expect(after.every((element, index) => element === before[index])).toBe(true);
			expect(late(container)).toEqual(expected);
			expect(inputs.map((input) => input.value)).toEqual(inputs.map((_, i) => `typed ${i}`));
			expect(document.activeElement).toBe(focused);
			expect([...container.querySelectorAll('input')].map((input) => input.id)).toEqual(ids);
			expect(new Set(ids).size).toBe(ids.length);
			await act(() => root.unmount());
		},
	);

	it.each(pages)('prerenders %s with a new promise for every read', async (page, expected) => {
		const { html } = await prerender(server[page], { load: lateData(true).load });
		expect(late(open(html))).toEqual(expected);
	});

	it('finds the data again when every read makes a new promise', async () => {
		const { load } = lateData(true);
		const { html, errors } = await collectReadableStream(server.ReadsInFragment, { load });
		expect(errors).toEqual([]);
		expect(late(open(html))).toEqual(['a: apple', 'b: bread']);
	});

	it('gives each of two fragments its own data', async () => {
		const { load, arrived } = lateData();
		const sold = () => arrived.includes('a');
		const { html, errors } = await collectReadableStream(server.OtherFragment, { load, sold });
		const container = open(html);
		expect(errors).toEqual([]);
		expect(late(container)).toEqual(['b: bread']);
		expect(container.querySelector('b')?.textContent).toBe('Sold out');
	});
});
