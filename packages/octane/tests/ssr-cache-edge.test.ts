// @vitest-environment node
// Edge request isolation from https://github.com/react/react/pull/38730
import { AsyncLocalStorage } from 'node:async_hooks';
import { createContext, Script } from 'node:vm';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

const bundle = await build({
	stdin: { contents: 'export * from "octane/server"', resolveDir: import.meta.dirname },
	bundle: true,
	platform: 'neutral',
	format: 'iife',
	globalName: 'Octane',
	define: { 'process.env.NODE_ENV': '"production"' },
	write: false,
});
const script = new Script(bundle.outputFiles[0].text);
const timers = { setTimeout, clearTimeout, queueMicrotask };
const globals = { AbortController, ReadableStream, TextEncoder, ...timers };
function renderer(context = createContext({ ...globals })) {
	script.runInContext(context);
	return context['Octane'] as typeof import('octane/server');
}

it('protects hooks when the cache and renderer come from different bundles', () => {
	const context = createContext({ ...globals });
	const { cache } = renderer(context);
	const { renderToStaticMarkup, useState } = renderer(context);
	const read = cache(() => useState('invalid')[0]);
	expect(() => renderToStaticMarkup(read)).toThrow(/Minified Octane error #377/);
});

it('does not share reads after await across requests without async storage', async () => {
	const { cache, renderToReadableStream, use, createElement: h } = renderer();
	const user = new AsyncLocalStorage<string>();
	let reads = 0;
	const read = cache(() => {
		reads++;
		return user.getStore()!;
	});
	const load = cache(async () => {
		await 0;
		return read() + read();
	});
	const render = (id: string) =>
		user.run(id, () => renderToReadableStream(() => h('b', null, use(load()))));
	const [a, b] = await Promise.all([render('A'), render('B')]);
	expect(await new Response(a).text()).toContain('<b>AA</b>');
	expect(await new Response(b).text()).toContain('<b>BB</b>');
	expect(reads).toBe(4);
});

it('restores a synchronous render if a nested renderer gains async storage', () => {
	const context = createContext({ ...globals });
	const outer = renderer(context);
	let calls = 0;
	const read = outer.cache(() => ++calls);
	const result = outer.renderToStaticMarkup(() => {
		const before = read();
		context['AsyncLocalStorage'] = AsyncLocalStorage;
		let bound!: () => number;
		const inner = renderer(context).renderToStaticMarkup(() => {
			bound = AsyncLocalStorage.bind(read);
			return String(read());
		});
		return [before, inner.html, bound(), read()].join('/');
	});
	expect(result.html).toBe('1/2/3/1');
});

it('does not inherit the pinging request when async storage loads late', async () => {
	const context = createContext({ ...globals });
	const { cache, renderToReadableStream, use, createElement: h } = renderer(context);
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let calls = 0;
	const read = cache(() => ++calls);
	const load = cache(async () => {
		const before = read();
		await 0;
		return before + ':' + read();
	});
	const first = renderToReadableStream(() => {
		read();
		started.resolve();
		use(gate.promise);
		return h('b', null, use(load()));
	});
	await started.promise;
	context['AsyncLocalStorage'] = AsyncLocalStorage;
	const second = renderer(context).renderToStaticMarkup(() => {
		const id = read();
		gate.resolve();
		return String(id);
	});
	expect(second.html).toBe('2');
	expect(await new Response(await first).text()).toContain('<b>1:1</b>');
});
