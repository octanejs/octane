import { afterEach, describe, expect, it, vi } from 'vitest';
import { __setServiceScopeSource, provides, service, take } from 'octane/inject';
import { createServiceHost } from 'octane/inject/host';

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

describe('starting and stopping', () => {
	it('starts each plug-in after what it needs and stops it before', async () => {
		const log: string[] = [];
		// Listed dependents first: the order comes from needs, not from the list.
		const host = createServiceHost([notesPlugin(log), dbPlugin('main', log)]);
		await host.start();
		expect(log).toEqual(['open main', 'open notes on main']);
		await host.stop();
		expect(log.slice(2)).toEqual(['close notes on main', 'close main']);
	});

	it('names a need that nothing provides', async () => {
		const host = createServiceHost([notesPlugin()]);
		await expect(host.start()).rejects.toMatchObject({
			code: 'OCTANE_SERVICE_MISSING',
			message: '"notes" needs "db", which nothing provides here',
		});
	});

	it('refuses a circle and names its path', async () => {
		const A = service<number>('a');
		const B = service<number>('b');
		const host = createServiceHost([
			provides(A, { needs: [B], setup: ({ provide }) => provide(A, 1) }),
			provides(B, { needs: [A], setup: ({ provide }) => provide(B, 2) }),
		]);
		await expect(host.start()).rejects.toMatchObject({
			code: 'OCTANE_SERVICE_CYCLE',
			message: '"a" needs itself: a → b → a',
		});
	});

	it('refuses a place plug-in that needs a per-request service', async () => {
		const Greeter = service<string>('greeter');
		const host = createServiceHost([
			wordsPlugin,
			provides(Greeter, { needs: [Words], setup: ({ provide }) => provide(Greeter, 'hi') }),
		]);
		await expect(host.start()).rejects.toMatchObject({ code: 'OCTANE_SERVICE_LIFETIME' });
	});

	it('refuses two plug-ins for one service', () => {
		expect(() => createServiceHost([dbPlugin('a'), dbPlugin('b')])).toThrow(
			/Two plug-ins provide "db"/,
		);
	});

	it('undoes a failed start and can start again', async () => {
		const log: string[] = [];
		let broken = true;
		const host = createServiceHost([
			dbPlugin('main', log),
			provides(Notes, {
				needs: [Db],
				setup({ use, provide, undo }) {
					undo(() => log.push('undo half-open notes'));
					if (broken) throw new Error('no table');
					provide(Notes, { db: use(Db), closed: false });
				},
			}),
		]);
		await expect(host.start()).rejects.toThrow('no table');
		expect(log).toEqual(['open main', 'undo half-open notes', 'close main']);
		expect(() => host.open({ request: request() })).toThrow(/Start the service host/);

		broken = false;
		await host.start();
		expect(host.open({ request: request() }).take(Notes).db.name).toBe('main');
	});

	it('refuses use of a service missing from needs, and a setup that provides nothing', async () => {
		const sneaky = createServiceHost([
			dbPlugin('main'),
			provides(Notes, {
				setup({ use, provide }) {
					provide(Notes, { db: use(Db), closed: false });
				},
			}),
		]);
		await expect(sneaky.start()).rejects.toMatchObject({ code: 'OCTANE_SERVICE_UNDECLARED' });

		const silent = createServiceHost([provides(Db, { setup() {} })]);
		await expect(silent.start()).rejects.toMatchObject({ code: 'OCTANE_SERVICE_PROVIDE' });
	});

	it('runs every undo on stop and reports the ones that fail', async () => {
		const log: string[] = [];
		const host = createServiceHost([
			provides(Db, {
				setup({ provide, undo }) {
					undo(() => log.push('first'));
					undo(() => {
						throw new Error('stuck');
					});
					provide(Db, { name: 'main', closed: false });
				},
			}),
		]);
		await host.start();
		await expect(host.stop()).rejects.toMatchObject({ errors: [new Error('stuck')] });
		expect(log).toEqual(['first']);
	});
});

describe('requests', () => {
	it('makes a per-request service once per request, and place services once', async () => {
		const host = createServiceHost([dbPlugin('main'), notesPlugin(), wordsPlugin]);
		await host.start();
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
		const host = createServiceHost([
			dbPlugin('main'),
			wordsPlugin,
			provides(Greeting, {
				needs: [Db, Words],
				each: ({ use }) => `${use(Words).locale}@${use(Db).name}`,
			}),
		]);
		await host.start();
		expect(host.open({ request: request('fr') }).take(Greeting)).toBe('fr@main');
	});

	it('undoes per-request services when the request closes, once', async () => {
		const log: string[] = [];
		const Session = service<{ id: string }>('session', { each: 'request' });
		const host = createServiceHost([
			provides(Session, {
				each({ undo }) {
					undo(() => log.push('end session'));
					return { id: 's1' };
				},
			}),
		]);
		await host.start();
		const scope = host.open({ request: request() });
		scope.take(Session);
		scope.close();
		scope.close();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(log).toEqual(['end session']);
		expect(scope.take(Session)).toEqual({ id: 's1' });
	});

	it('fails a request that asks for what nothing provides', async () => {
		const host = createServiceHost([dbPlugin('main')]);
		await host.start();
		expect(() => host.open({ request: request() }).take(Notes)).toThrow(
			'Nothing provides "notes" here',
		);
	});

	it('refuses a per-request service that returns a promise', async () => {
		const Late = service<Promise<number>>('late', { each: 'request' });
		const host = createServiceHost([provides(Late, { each: async () => 1 })]);
		await host.start();
		expect(() => host.open({ request: request() }).take(Late)).toThrow(/returned a promise/);
	});

	it('take() reads the running request and fails outside one', async () => {
		const host = createServiceHost([dbPlugin('main')]);
		await host.start();
		expect(() => take(Db)).toThrow(/needs a running request/);
		const scope = host.open({ request: request() });
		__setServiceScopeSource(() => scope);
		expect(take(Db).name).toBe('main');
	});

	it('matches a service by key across separately evaluated copies of its module', async () => {
		const host = createServiceHost([dbPlugin('main')]);
		await host.start();
		const copy = service<Db>('db');
		expect(host.open({ request: request() }).take(copy).name).toBe('main');
	});
});

describe('replacing a plug-in while requests run', () => {
	it('keeps a running request on what it started with, and gives new requests the new one', async () => {
		const log: string[] = [];
		const host = createServiceHost([dbPlugin('one', log), notesPlugin(log)]);
		await host.start();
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
		const host = createServiceHost([dbPlugin('one', log)]);
		await host.start();
		await host.replace(dbPlugin('two', log));
		await vi.waitFor(() => expect(log).toEqual(['open one', 'open two', 'close one']));
	});

	it('keeps a plug-in open while any older request can still see it', async () => {
		const log: string[] = [];
		const host = createServiceHost([dbPlugin('one', log), notesPlugin(log)]);
		await host.start();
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
		const host = createServiceHost([dbPlugin('one')], { drain: 1000 });
		await host.start();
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
		const host = createServiceHost([dbPlugin('one', log), notesPlugin(log)]);
		await host.start();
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
		const host = createServiceHost([dbPlugin('one', log), wordsPlugin]);
		await host.start();
		const running = host.open({ request: request('fr') });
		await host.replace(provides(Words, { each: () => ({ locale: 'preview' }) }));
		expect(running.take(Words).locale).toBe('fr');
		expect(host.open({ request: request('fr') }).take(Words).locale).toBe('preview');
		expect(log).toEqual(['open one']);
	});

	it('adds a plug-in for a service nothing provided before', async () => {
		const host = createServiceHost([dbPlugin('one')]);
		await host.start();
		await host.replace(notesPlugin());
		expect(host.open({ request: request() }).take(Notes).db.name).toBe('one');
	});

	it('runs overlapping replacements one at a time, in call order', async () => {
		const host = createServiceHost([dbPlugin('one')]);
		await host.start();
		await Promise.all([host.replace(dbPlugin('two')), host.replace(dbPlugin('three'))]);
		expect(host.open({ request: request() }).take(Db).name).toBe('three');
	});
});
