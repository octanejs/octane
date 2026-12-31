import { afterEach, describe, expect, it, vi } from 'vitest';
import { __setServiceScopeSource, inject, provides, service, take } from 'octane/inject';
import { createServiceHost, pluginsOf } from 'octane/inject/host';

interface Db {
	name: string;
	closed: boolean;
}
interface Notes {
	db: Db;
	closed: boolean;
}
interface Words {
	locale: string;
}

const Db = service<Db>('db');
const Notes = service<Notes>('notes');
const Words = service<Words>('words', { each: 'request' });

const request = (locale = 'en') =>
	new Request('http://app.test/', { headers: { 'accept-language': locale } });

function dbPlugin(name: string, log: string[] = []) {
	return provides(Db, {
		setup({ provide, undo }) {
			const db: Db = { name, closed: false };
			log.push(`open ${name}`);
			undo(() => {
				db.closed = true;
				log.push(`close ${name}`);
			});
			provide(Db, db);
		},
	});
}

function notesPlugin(log: string[] = []) {
	return provides(Notes, {
		needs: [Db],
		async setup({ use, provide, undo }) {
			const notes: Notes = { db: use(Db), closed: false };
			await Promise.resolve();
			log.push(`open notes on ${notes.db.name}`);
			undo(() => {
				notes.closed = true;
				log.push(`close notes on ${notes.db.name}`);
			});
			provide(Notes, notes);
		},
	});
}

const wordsPlugin = provides(Words, {
	each: ({ request }) => ({ locale: request.headers.get('accept-language') ?? 'en' }),
});

afterEach(() => {
	__setServiceScopeSource(() => undefined);
	vi.useRealTimers();
});

describe('service contracts', () => {
	it('refuses a provider whose lifetime differs from the contract', () => {
		expect(() => provides(Db, { each: () => ({ name: 'x', closed: false }) })).toThrow(
			/lives as long as its place/,
		);
		expect(() => provides(Words, () => ({ locale: 'en' }))).toThrow(/made for each request/);
		expect(() => provides(Db, {} as never)).toThrow(/either setup or each/);
	});

	it('refuses an empty key', () => {
		expect(() => service('')).toThrow(TypeError);
	});
});

/** A host with these plug-ins added. */
async function hostWith(...plugins: Parameters<ReturnType<typeof createServiceHost>['add']>) {
	const host = createServiceHost();
	await host.add(...plugins);
	return host;
}

describe('adding and stopping', () => {
	it('starts each plug-in after what it needs and stops it before', async () => {
		const log: string[] = [];
		// Listed dependents first: the order comes from needs, not from the list.
		const host = await hostWith(notesPlugin(log), dbPlugin('main', log));
		expect(log).toEqual(['open main', 'open notes on main']);
		await host.stop();
		expect(log.slice(2)).toEqual(['close notes on main', 'close main']);
	});

	it('lets a plug-in wait until a later call adds what it needs', async () => {
		const log: string[] = [];
		const host = await hostWith(notesPlugin(log));
		expect(log).toEqual([]);
		await expect(host.ready()).rejects.toMatchObject({
			code: 'OCTANE_SERVICE_MISSING',
			message: '"notes" needs "db", which nothing provides here',
		});
		expect(() => host.open({ request: request() }).take(Notes)).toThrow(
			'"notes" needs "db", which nothing provides here',
		);

		await host.add(dbPlugin('main', log));
		await host.ready();
		expect(log).toEqual(['open main', 'open notes on main']);
		expect(host.open({ request: request() }).take(Notes).db.name).toBe('main');
	});

	it('names the first missing need behind a chain of waiting plug-ins', async () => {
		const Index = service<Notes>('index');
		const host = await hostWith(
			notesPlugin(),
			provides(Index, { needs: [Notes], setup: ({ use, provide }) => provide(Index, use(Notes)) }),
		);
		await expect(host.ready()).rejects.toThrow(/^"notes" needs "db", which nothing provides here$/);
		expect(() => host.open({ request: request() }).take(Index)).toThrow(
			'"index" has not started: "notes" needs "db", which nothing provides here',
		);
	});

	it('does not show a running request the plug-ins added after it began', async () => {
		const host = await hostWith(dbPlugin('main'));
		const running = host.open({ request: request() });
		await host.add(notesPlugin());
		expect(() => running.take(Notes)).toThrow('Nothing provides "notes" here');
		expect(host.open({ request: request() }).take(Notes).db.name).toBe('main');
	});

	it('refuses a circle and names its path', async () => {
		const A = service<number>('a');
		const B = service<number>('b');
		const host = await hostWith(provides(A, { needs: [B], setup: ({ provide }) => provide(A, 1) }));
		await expect(
			host.add(provides(B, { needs: [A], setup: ({ provide }) => provide(B, 2) })),
		).rejects.toMatchObject({
			code: 'OCTANE_SERVICE_CYCLE',
			message: '"a" needs itself: a → b → a',
		});
	});

	it('refuses a place plug-in that needs a per-request service', async () => {
		const Greeter = service<string>('greeter');
		const greeter = provides(Greeter, {
			needs: [Words],
			setup: ({ provide }) => provide(Greeter, 'hi'),
		});
		await expect(hostWith(wordsPlugin, greeter)).rejects.toMatchObject({
			code: 'OCTANE_SERVICE_LIFETIME',
		});
	});

	it('refuses a second plug-in for one service, in one call or a later one', async () => {
		await expect(hostWith(dbPlugin('a'), dbPlugin('b'))).rejects.toThrow(
			/Two plug-ins provide "db"/,
		);
		const host = await hostWith(dbPlugin('a'));
		await expect(host.add(dbPlugin('b'))).rejects.toMatchObject({
			code: 'OCTANE_SERVICE_DUPLICATE',
		});
		expect(host.open({ request: request() }).take(Db).name).toBe('a');
	});

	it('undoes a failed add, keeps what ran before, and can add again', async () => {
		const log: string[] = [];
		let broken = true;
		const notes = provides(Notes, {
			needs: [Db],
			setup({ use, provide, undo }) {
				undo(() => log.push('undo half-open notes'));
				if (broken) throw new Error('no table');
				provide(Notes, { db: use(Db), closed: false });
			},
		});
		const host = await hostWith(dbPlugin('main', log));
		await expect(host.add(notes)).rejects.toThrow('no table');
		expect(log).toEqual(['open main', 'undo half-open notes']);
		expect(() => host.open({ request: request() }).take(Notes)).toThrow(/Nothing provides/);

		broken = false;
		await host.add(notes);
		expect(host.open({ request: request() }).take(Notes).db.name).toBe('main');
	});

	it('refuses use of a service missing from needs, and a setup that provides nothing', async () => {
		const sneaky = provides(Notes, {
			setup({ use, provide }) {
				provide(Notes, { db: use(Db), closed: false });
			},
		});
		await expect(hostWith(dbPlugin('main'), sneaky)).rejects.toMatchObject({
			code: 'OCTANE_SERVICE_UNDECLARED',
		});
		await expect(hostWith(provides(Db, { setup() {} }))).rejects.toMatchObject({
			code: 'OCTANE_SERVICE_PROVIDE',
		});
	});

	it('runs every undo on stop, reports the ones that fail, and is empty afterwards', async () => {
		const log: string[] = [];
		const host = await hostWith(
			provides(Db, {
				setup({ provide, undo }) {
					undo(() => log.push('first'));
					undo(() => {
						throw new Error('stuck');
					});
					provide(Db, { name: 'main', closed: false });
				},
			}),
		);
		await expect(host.stop()).rejects.toMatchObject({ errors: [new Error('stuck')] });
		expect(log).toEqual(['first']);
		expect(() => host.open({ request: request() }).take(Db)).toThrow(/Nothing provides/);
		await host.add(dbPlugin('again'));
		expect(host.open({ request: request() }).take(Db).name).toBe('again');
	});

	it('gathers the plug-ins that service files export', async () => {
		const modules = {
			'./db.service.tsrx': { plugin: () => dbPlugin('main') },
			'./notes.service.tsrx': { plugin: () => notesPlugin(), other: () => 1 },
			'./plain.tsrx': { helper: () => 1 },
		};
		const host = await hostWith(...pluginsOf(modules));
		await host.ready();
		expect(host.open({ request: request() }).take(Notes).db.name).toBe('main');
	});
});

describe('requests', () => {
	it('makes a per-request service once per request, and place services once', async () => {
		const host = await hostWith(dbPlugin('main'), notesPlugin(), wordsPlugin);
		const fr = host.open({ request: request('fr') });
		const de = host.open({ request: request('de') });
		expect(fr.take(Words).locale).toBe('fr');
		expect(de.take(Words).locale).toBe('de');
		expect(fr.take(Words)).toBe(fr.take(Words));
		expect(fr.take(Words)).not.toBe(de.take(Words));
		expect(fr.take(Notes)).toBe(de.take(Notes));
	});

	it('lets a per-request service use place and per-request services it needs', async () => {
		const Greeting = service<string>('greeting', { each: 'request' });
		const host = await hostWith(
			dbPlugin('main'),
			wordsPlugin,
			provides(Greeting, {
				needs: [Db, Words],
				each: ({ use }) => `${use(Words).locale}@${use(Db).name}`,
			}),
		);
		expect(host.open({ request: request('fr') }).take(Greeting)).toBe('fr@main');
	});

	it('undoes per-request services when the request closes, once', async () => {
		const log: string[] = [];
		const Session = service<{ id: string }>('session', { each: 'request' });
		const host = await hostWith(
			provides(Session, {
				each({ undo }) {
					undo(() => log.push('end session'));
					return { id: 's1' };
				},
			}),
		);
		const scope = host.open({ request: request() });
		scope.take(Session);
		scope.close();
		scope.close();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(log).toEqual(['end session']);
		expect(scope.take(Session)).toEqual({ id: 's1' });
	});

	it('fails a request that asks for what nothing provides', async () => {
		const host = await hostWith(dbPlugin('main'));
		expect(() => host.open({ request: request() }).take(Notes)).toThrow(
			'Nothing provides "notes" here',
		);
	});

	it('refuses a per-request service that returns a promise', async () => {
		const Late = service<Promise<number>>('late', { each: 'request' });
		const host = await hostWith(provides(Late, { each: async () => 1 }));
		expect(() => host.open({ request: request() }).take(Late)).toThrow(/returned a promise/);
	});

	it('take() reads the running request and fails outside one', async () => {
		const host = await hostWith(dbPlugin('main'));
		expect(() => take(Db)).toThrow(/no services are running/);
		expect(inject).toBe(take);
		const scope = host.open({ request: request() });
		__setServiceScopeSource(() => scope);
		expect(take(Db).name).toBe('main');
	});

	it('matches a service by key across separately evaluated copies of its module', async () => {
		const host = await hostWith(dbPlugin('main'));
		const copy = service<Db>('db');
		expect(host.open({ request: request() }).take(copy).name).toBe('main');
	});
});

describe('replacing a plug-in while requests run', () => {
	it('keeps a running request on what it started with, and gives new requests the new one', async () => {
		const log: string[] = [];
		const host = await hostWith(dbPlugin('one', log), notesPlugin(log));
		const running = host.open({ request: request() });
		const before = running.take(Notes);

		await host.replace(dbPlugin('two', log));

		// The running request still sees the old pair, both still open.
		expect(running.take(Db).name).toBe('one');
		expect(running.take(Notes)).toBe(before);
		expect(before.closed).toBe(false);
		expect(before.db.closed).toBe(false);

		// A new request sees the new database, and notes restarted on top of it.
		const fresh = host.open({ request: request() });
		expect(fresh.take(Db).name).toBe('two');
		expect(fresh.take(Notes).db.name).toBe('two');

		running.close();
		await vi.waitFor(() => expect(before.db.closed).toBe(true));
		// Dependents stop before what they need.
		expect(log.slice(-2)).toEqual(['close notes on one', 'close one']);
		expect(fresh.take(Notes).closed).toBe(false);
	});

	it('stops the old plug-in at once when no request is using it', async () => {
		const log: string[] = [];
		const host = await hostWith(dbPlugin('one', log));
		await host.replace(dbPlugin('two', log));
		await vi.waitFor(() => expect(log).toEqual(['open one', 'open two', 'close one']));
	});

	it('keeps a plug-in open while any older request can still see it', async () => {
		const log: string[] = [];
		const host = await hostWith(dbPlugin('one', log), notesPlugin(log));
		const first = host.open({ request: request() });

		// Generation 2 keeps database "one" and restarts nothing but notes.
		await host.replace(notesPlugin(log));
		const second = host.open({ request: request() });
		// Generation 3 retires database "one", which the first request still holds.
		await host.replace(dbPlugin('two', log));

		second.close();
		// Long enough for a wrongly started stop to finish.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(first.take(Db).closed).toBe(false);

		first.close();
		await vi.waitFor(() => expect(first.take(Db).closed).toBe(true));
	});

	it('stops the old plug-in after the drain time even if a request never ends', async () => {
		vi.useFakeTimers();
		const host = createServiceHost({ drain: 1000 });
		await host.add(dbPlugin('one'));
		const stuck = host.open({ request: request() });
		const old = stuck.take(Db);
		await host.replace(dbPlugin('two'));

		await vi.advanceTimersByTimeAsync(999);
		expect(old.closed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(old.closed).toBe(true);

		// A late close is harmless and does not disturb the new generation.
		stuck.close();
		expect(host.open({ request: request() }).take(Db).closed).toBe(false);
	});

	it('keeps the running services when a replacement fails to start', async () => {
		const log: string[] = [];
		const host = await hostWith(dbPlugin('one', log), notesPlugin(log));
		const bad = provides(Db, {
			setup() {
				throw new Error('refused');
			},
		});
		await expect(host.replace(bad)).rejects.toThrow('refused');
		const scope = host.open({ request: request() });
		expect(scope.take(Db).name).toBe('one');
		expect(scope.take(Notes).closed).toBe(false);
		expect(log).toEqual(['open one', 'open notes on one']);
	});

	it('swaps a per-request plug-in without restarting anything', async () => {
		const log: string[] = [];
		const host = await hostWith(dbPlugin('one', log), wordsPlugin);
		const running = host.open({ request: request('fr') });
		await host.replace(provides(Words, { each: () => ({ locale: 'preview' }) }));
		expect(running.take(Words).locale).toBe('fr');
		expect(host.open({ request: request('fr') }).take(Words).locale).toBe('preview');
		expect(log).toEqual(['open one']);
	});

	it('stops the plug-ins a replacement leaves waiting', async () => {
		const Disk = service<string>('disk');
		const log: string[] = [];
		const host = await hostWith(dbPlugin('one', log), notesPlugin(log));
		const needy = provides(Db, {
			needs: [Disk],
			setup: ({ provide }) => provide(Db, { name: 'needy', closed: false }),
		});
		await host.replace(needy);
		await vi.waitFor(() => expect(log.slice(-2)).toEqual(['close notes on one', 'close one']));
		expect(() => host.open({ request: request() }).take(Notes)).toThrow(
			'"notes" has not started: "db" needs "disk", which nothing provides here',
		);

		await host.add(provides(Disk, () => 'ssd'));
		expect(host.open({ request: request() }).take(Notes).db.name).toBe('needy');
	});

	it('runs overlapping replacements one at a time, in call order', async () => {
		const host = await hostWith(dbPlugin('one'));
		await Promise.all([host.replace(dbPlugin('two')), host.replace(dbPlugin('three'))]);
		expect(host.open({ request: request() }).take(Db).name).toBe('three');
	});
});
