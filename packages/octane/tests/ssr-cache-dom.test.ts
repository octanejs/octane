// ReactDOMFizzServerEdge-test.js in https://github.com/react/react/pull/38730
import { AsyncLocalStorage } from 'node:async_hooks';
import { expect, it, vi } from 'vitest';

it.each(['first', 'later'])(
	'isolates reads after await from client preloads when the client loads %s',
	async (order) => {
		vi.resetModules();
		const user = new AsyncLocalStorage<string>();
		const reads: string[] = [];
		function compute(key: number) {
			const id = user.getStore()!;
			reads.push(id + key);
			return id;
		}
		const client = () => import('octane');
		const early = order === 'first' ? (await client()).cache(compute) : null;
		const { cache, createElement: h, use } = await import('octane/server');
		const { prerender } = await import('octane/static');
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let read = early ?? cache(compute);
		const load = cache(async () => {
			const before = read(1);
			if (reads.length === 2) started.resolve();
			await gate.promise;
			return before + read(1) + read(2) + read(2);
		});
		const Page = () => h('b', null, use(load()));
		const render = (id: string) => user.run(id, () => prerender(Page));
		const pages = Promise.all([render('A'), render('B')]);
		await started.promise;
		// A late client wrapper must find the server's entry by original function.
		if (!early) read = (await client()).cache(compute);
		gate.resolve();
		user.run('client', () => {
			read(2);
			read(2);
		});
		const [a, b] = await pages;
		expect(a.html).toContain('<b>AAAA</b>');
		expect(b.html).toContain('<b>BBBB</b>');
		expect(reads).toEqual(['A1', 'B1', 'client2', 'A2', 'B2']);
	},
);
