// Plain SharedWorker + navigator.locks reduction for octanejs/octane#3599, no Octane.
// Run: PLAYWRIGHT_BROWSER=webkit node reduce.ts [scenario...]
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser, BrowserContext, Page } from 'playwright';

const repo = process.env.REPO ?? process.cwd();
const { launchBrowser, browserName } = (await import(
	`${repo}/test-utils/playwright-browser.ts`
)) as typeof import('../../test-utils/playwright-browser.ts');

const WORKER = `
const id = Math.random().toString(36).slice(2, 8);
let count = 0;
let connects = 0;
const lock = 'worker-life:' + id;
const held = new Promise((resolve) => {
	navigator.locks.request(lock, () => { resolve(); return new Promise(() => {}); });
});
onconnect = (event) => {
	connects++;
	const port = event.ports[0];
	port.onmessage = async ({ data: [n, cmd, arg] }) => {
		if (cmd === 'next') port.postMessage([n, { id, count: ++count, connects }]);
		else if (cmd === 'ping') port.postMessage([n, { id, count, connects }]);
		else if (cmd === 'lock') { await held; port.postMessage([n, lock]); }
		else if (cmd === 'pagelock') {
			// The page's own lock: granted to the worker once the page has gone.
			navigator.locks.request(arg, () => { pageGone.push(arg); });
			port.postMessage([n, 'watching']);
		}
		else if (cmd === 'gone') port.postMessage([n, pageGone]);
		else if (cmd === 'query') port.postMessage([n, await navigator.locks.query()]);
	};
};
const pageGone = [];
`;

const PAGE = `<!doctype html><title>t</title><script>
const log = (window.__log = []);
const t0 = performance.now();
const note = (s) => log.push(Math.round(performance.now() - t0) + 'ms ' + s);
let n = 0;
const waiting = new Map();
window.connect = (name = 'w') => {
	const sw = new SharedWorker('/sw.js', { name });
	sw.onerror = (e) => note('SharedWorker error event: ' + (e.message || e.type));
	sw.port.onmessage = ({ data: [id, value] }) => { waiting.get(id)?.(value); waiting.delete(id); };
	sw.port.onmessageerror = () => note('messageerror');
	window.sw = sw;
	return true;
};
window.call = (cmd, arg, timeout = 3000) => new Promise((resolve) => {
	const id = n++;
	const timer = setTimeout(() => { waiting.delete(id); resolve('TIMEOUT'); }, timeout);
	waiting.set(id, (value) => { clearTimeout(timer); resolve(value); });
	window.sw.port.postMessage([id, cmd, arg]);
});
// Hold a lock for the page's life, as Octane's tab does, and tell the worker its name.
window.holdPageLock = () => {
	const name = 'page:' + Math.random().toString(36).slice(2, 8);
	window.pageLockName = name;
	window.releasePageLock = null;
	navigator.locks.request(name, () => new Promise((r) => (window.releasePageLock = r)));
	return window.call('pagelock', name);
};
window.watchWorkerLock = async () => {
	const lock = await window.call('lock');
	if (lock === 'TIMEOUT') return 'TIMEOUT';
	navigator.locks.request(lock, () => { window.workerLockGranted = true; note('worker lock ' + lock + ' granted'); });
	return lock;
};
window.reconnectOnStop = (delay) => window.call('lock').then((lock) => new Promise((resolve) => {
	navigator.locks.request(lock, () => {
		note('worker lock granted');
		const go = () => {
			window.closePort();
			window.connect('w');
			window.call('next', undefined, 5000).then((v) => { note('reconnected next ' + JSON.stringify(v)); resolve(v); });
		};
		if (delay < 0) go(); else setTimeout(go, delay);
	});
	window.reconnectArmed = true;
}));
window.closePort = () => { window.sw.port.close(); window.sw = null; };
window.query = async () => {
	const { held, pending } = await navigator.locks.query();
	return { held: held.map((l) => l.name), pending: pending.map((l) => l.name) };
};
</script>`;

const server = createServer((req, res) => {
	if (req.url === '/sw.js') res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(WORKER);
	else res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const browser: Browser = await launchBrowser({ headless: process.env.HEADED ? false : true });

async function tab(context: BrowserContext, name = 'w', pageLock = false) {
	const page = await context.newPage();
	await page.goto(url);
	await page.evaluate((name) => window.connect(name), name);
	if (pageLock) await page.evaluate(() => window.holdPageLock());
	return page;
}
const next = (p: Page) => p.evaluate(() => window.call('next'));
const fmt = (v: any) => (typeof v === 'string' ? v : `${v.id}#${v.count}(c${v.connects})`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines: string[] = [];
const out = (s: string) => {
	lines.push(s);
	console.log(s);
};
async function state(label: string, p: Page) {
	out(
		`    ${label}: workerLockGranted=${await p.evaluate(() => !!window.workerLockGranted)} locks=${JSON.stringify(await p.evaluate(() => window.query()))} log=${JSON.stringify(await p.evaluate(() => window.__log))}`,
	);
}

type Scenario = (context: BrowserContext) => Promise<void>;
const scenarios: Record<string, Scenario> = {
	// callie's: A creates and calls, B joins, A calls, A closes, B calls, C joins.
	async closeCreator(context) {
		const a = await tab(context);
		out(`  A next ${fmt(await next(a))}`);
		await a.evaluate(() => window.watchWorkerLock());
		const b = await tab(context);
		out(`  B next ${fmt(await next(b))}`);
		await b.evaluate(() => window.watchWorkerLock());
		out(`  A next ${fmt(await next(a))}`);
		await a.close();
		out('  A closed');
		out(`  B next ${fmt(await next(b))}`);
		await sleep(500);
		await state('B', b);
		const c = await tab(context);
		out(`  C next ${fmt(await next(c))}`);
		out(`  B next ${fmt(await next(b))}`);
	},
	async closeNewest(context) {
		const a = await tab(context);
		out(`  A next ${fmt(await next(a))}`);
		await a.evaluate(() => window.watchWorkerLock());
		const b = await tab(context);
		out(`  B next ${fmt(await next(b))}`);
		out(`  A next ${fmt(await next(a))}`);
		await b.close();
		out('  B closed');
		out(`  A next ${fmt(await next(a))}`);
		await sleep(500);
		await state('A', a);
		const c = await tab(context);
		out(`  C next ${fmt(await next(c))}`);
	},
	// The creator only closes its port; its page stays.
	async creatorClosesPort(context) {
		const a = await tab(context);
		out(`  A next ${fmt(await next(a))}`);
		const b = await tab(context);
		out(`  B next ${fmt(await next(b))}`);
		await b.evaluate(() => window.watchWorkerLock());
		await a.evaluate(() => window.closePort());
		out('  A closed its port');
		out(`  B next ${fmt(await next(b))}`);
		await sleep(500);
		await state('B', b);
		const c = await tab(context);
		out(`  C next ${fmt(await next(c))}`);
	},
	async joinerClosesPort(context) {
		const a = await tab(context);
		out(`  A next ${fmt(await next(a))}`);
		await a.evaluate(() => window.watchWorkerLock());
		const b = await tab(context);
		out(`  B next ${fmt(await next(b))}`);
		await b.evaluate(() => window.closePort());
		out('  B closed its port');
		out(`  A next ${fmt(await next(a))}`);
		await sleep(500);
		await state('A', a);
		const c = await tab(context);
		out(`  C next ${fmt(await next(c))}`);
	},
	// The creator closes its port and connects to another worker, as Octane's scope change does.
	async creatorChangesWorker(context) {
		const a = await tab(context);
		out(`  A next ${fmt(await next(a))}`);
		const b = await tab(context);
		out(`  B next ${fmt(await next(b))}`);
		await b.evaluate(() => window.watchWorkerLock());
		await a.evaluate(() => {
			window.closePort();
			window.connect('other');
		});
		out(`  A (other) next ${fmt(await next(a))}`);
		out(`  B next ${fmt(await next(b))}`);
		await sleep(500);
		await state('B', b);
	},
	// #3595's test in plain APIs: a, b; c, d; a closes; e opens and closes; b changes worker.
	async octaneOrder(context) {
		const a = await tab(context, 'w', true);
		const b = await tab(context, 'w', true);
		const counts = [];
		for (const p of [a, b, a, b, a]) counts.push(fmt(await next(p)));
		out(`  a b a b a: ${counts.join(' ')}`);
		const c = await tab(context, 'w', true);
		const d = await tab(context, 'w', true);
		for (const p of [b, c, d]) await p.evaluate(() => window.watchWorkerLock());
		out(`  c ${fmt(await next(c))} d ${fmt(await next(d))}`);
		await a.close();
		out(`  a closed; b ${fmt(await next(b))}`);
		const e = await tab(context, 'w', true);
		out(`  e ${fmt(await next(e))}`);
		await e.close();
		out(`  e closed; b ${fmt(await next(b))}`);
		await b.evaluate(() => {
			window.releasePageLock?.();
			window.closePort();
			window.connect('w:alice');
		});
		out(`  b changed worker; b ${fmt(await next(b))}`);
		out(`  c ${fmt(await next(c))}`);
		await sleep(500);
		await state('c', c);
		out(`  worker saw pages gone: ${JSON.stringify(await c.evaluate(() => window.call('gone')))}`);
	},
};

for (const delay of [-1, 0, 50, 500, 2000]) {
	scenarios[`reconnectAfterStop${delay}`] = async (context) => {
		const a = await tab(context);
		out(`  A next ${fmt(await next(a))}`);
		const b = await tab(context);
		out(`  B next ${fmt(await next(b))}`);
		const reconnected = b.evaluate((d) => window.reconnectOnStop(d), delay);
		await a.close();
		out(`  A closed; B reconnects ${delay < 0 ? 'in the grant' : `${delay}ms after the grant`}: ${await Promise.race([reconnected.then(fmt), sleep(10000).then(() => 'no grant in 10s')])}`);
		await state('B', b);
		const c = await tab(context);
		out(`  C next ${fmt(await next(c))}`);
		out(`  B next ${fmt(await next(b))}`);
	};
}
// The test's order again, pinging every open tab after each step.
scenarios.octaneOrderPing = async (context) => {
	const open = new Map<string, Page>();
	const ping = async (label: string) => {
		const seen = [];
		for (const [name, p] of open) seen.push(`${name}=${fmt(await p.evaluate(() => window.call('ping', undefined, 2000)))}`);
		out(`  ${label}: ${seen.join(' ')}`);
	};
	for (const name of ['a', 'b', 'c', 'd']) open.set(name, await tab(context, 'w', true));
	await ping('a b c d open');
	await open.get('a')!.close();
	open.delete('a');
	await ping('a closed');
	open.set('e', await tab(context, 'w', true));
	await ping('e opened');
	await open.get('e')!.close();
	open.delete('e');
	await ping('e closed');
	await open.get('b')!.evaluate(() => {
		window.releasePageLock?.();
		window.closePort();
		window.connect('w:alice');
	});
	await ping('b changed worker');
	await sleep(1000);
	await ping('1s later');
};
// Stop the worker the way each platform does (closing the tab that started it,
// then another tab), then have every surviving tab connect a NEW SharedWorker:
// in the grant of the worker's lock, or repeatedly while the stop happens.
async function stopWorker(context: BrowserContext) {
	const open = new Map<string, Page>();
	for (const name of ['a', 'b', 'c', 'd']) open.set(name, await tab(context, 'w', true));
	for (const name of ['b', 'c', 'd']) await open.get(name)!.evaluate(() => window.call('next'));
	return open;
}
scenarios.newConnectionAfterStop = async (context) => {
	const open = await stopWorker(context);
	const waits = ['b', 'c', 'd'].map((name) =>
		open.get(name)!.evaluate(() => window.reconnectOnStop(-1)).then((v) => `${name}=${fmt(v)}`),
	);
	await open.get('a')!.close();
	const e = await tab(context, 'w', true);
	await e.evaluate(() => window.call('next'));
	await e.close();
	out(`  a and e closed; new SharedWorker in the grant: ${(await Promise.race([Promise.all(waits).then((r) => r.join(' ')), sleep(15000).then(() => 'no grant in 15s')]))}`);
	for (const name of ['b', 'c', 'd']) await state(name, open.get(name)!);
};
scenarios.newConnectionsDuringStop = async (context) => {
	const open = await stopWorker(context);
	const d = open.get('d')!;
	// d keeps its old port, and opens a new SharedWorker every 25 ms for 3 s.
	const probes = d.evaluate(async () => {
		const results: string[] = [];
		const end = performance.now() + 3000;
		const tries: Promise<void>[] = [];
		while (performance.now() < end) {
			const sw = new SharedWorker('/sw.js', { name: 'w' });
			const at = Math.round(performance.now());
			tries.push(new Promise<void>((resolve) => {
				const timer = setTimeout(() => { results.push(`${at}:DEAD`); resolve(); }, 4000);
				sw.port.onmessage = ({ data: [, v] }) => { clearTimeout(timer); results.push(`${at}:${v.id}`); resolve(); };
				sw.port.postMessage([0, 'ping']);
			}));
			await new Promise((r) => setTimeout(r, 25));
		}
		await Promise.all(tries);
		return results;
	});
	await open.get('a')!.close();
	const e = await tab(context, 'w', true);
	await e.evaluate(() => window.call('next'));
	await e.close();
	const results = await probes;
	const ids = new Map<string, number>();
	for (const r of results) { const id = r.split(':')[1]!; ids.set(id, (ids.get(id) ?? 0) + 1); }
	out(`  ${results.length} new connections during the stop reached: ${JSON.stringify(Object.fromEntries(ids))}`);
	const dead = results.filter((r) => r.endsWith('DEAD'));
	if (dead.length) out(`  dead at (ms): ${dead.map((r) => r.split(':')[0]).join(' ')}; first/last probe at ${results[0]!.split(':')[0]}/${results.at(-1)!.split(':')[0]}`);
};
const pick = process.argv.slice(2);
const runs = Number(process.env.RUNS ?? 1);
for (const [name, scenario] of Object.entries(scenarios)) {
	if (pick.length && !pick.includes(name)) continue;
	for (let i = 0; i < runs; i++) {
		out(`${browserName} ${name}${runs > 1 ? ` run ${i + 1}` : ''}`);
		const context = await browser.newContext();
		try {
			await scenario(context);
		} catch (error) {
			out(`  FAILED: ${(error as Error).message.split('\n')[0]}`);
		} finally {
			await context.close();
		}
	}
}
await browser.close();
server.close();

declare global {
	interface Window {
		__log: string[];
		sw: SharedWorker | null;
		connect(name: string): boolean;
		call(cmd: string, arg?: unknown, timeout?: number): Promise<any>;
		holdPageLock(): Promise<unknown>;
		releasePageLock: (() => void) | null;
		watchWorkerLock(): Promise<string>;
		workerLockGranted?: boolean;
		closePort(): void;
		reconnectOnStop(delay: number): Promise<any>;
		reconnectArmed?: boolean;
		query(): Promise<{ held: string[]; pending: string[] }>;
	}
}
