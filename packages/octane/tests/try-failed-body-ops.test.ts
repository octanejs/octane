import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, flushSync, hydrateRoot, startTransition } from '../src/index.js';
import { resetFloatResourceState } from '../src/internal/client.js';
import { renderToString } from 'octane/server';
import { loadCompiledFixtureSource } from './_server-fixture';

// A @try body that throws is replaced by its catch arm. Whatever the failed
// render queued for commit belongs to content that never commits (#2043): its
// bag writes, its structure and its resources must not reach the page.
const SOURCE = `
import { ErrorBoundary, useState } from 'octane';
function Boom(props) @{
	if (props.bang) throw new Error('boom');
	<i>{'ok'}</i>
}
export function FailingBody(props) @{
	<main>
		@try {
			<section id="body" title={props.title}>
				<link rel="stylesheet" href={props.sheet} precedence="failed-body" />
				@if (props.extra) {
					<b id="extra">{'extra'}</b>
				}
				<Boom bang={props.bang} />
			</section>
		} @catch (err) {
			<p id="caught">{'caught'}</p>
		}
	</main>
}
export function FailingBoundary(props) @{
	<main>
		<ErrorBoundary fallback={<p id="caught">{'caught'}</p>}>
			<section id="body" title={props.title}>
				<link rel="stylesheet" href={props.sheet} precedence="failed-body" />
				@if (props.extra) {
					<b id="extra">{'extra'}</b>
				}
				<Boom bang={props.bang} />
			</section>
		</ErrorBoundary>
	</main>
}
function Leaf(props) @{
	const [state, setState] = useState({ title: 'before', bang: false });
	props.expose(setState);
	<span id="leaf" title={state.title}>
		<Boom bang={state.bang} />
	</span>
}
export function LeafBody(props) @{
	<main>
		@try {
			<Leaf expose={props.expose} />
		} @catch (err) {
			<p id="leaf-caught">{'caught'}</p>
		}
	</main>
}
function GlobalBoom() @{
	if ((globalThis as any).__failedBodyBang) throw new Error('boom');
	<i>{'ok'}</i>
}
function UpdatingField(props) @{
	const [value, setValue] = useState(props.value);
	if (value !== 'updated' && (globalThis as any).__failedBodyBang) setValue('updated');
	<input id="updating" value={value} onInput={() => {}} />
}
export function UpdatingBody(props) @{
	<main>
		@try {
			<section>
				<UpdatingField value={props.value} />
				<GlobalBoom />
			</section>
		} @catch (err) {
			<p id="updating-caught">{'caught'}</p>
		}
	</main>
}
export function HydratingBody(props) @{
	<main>
		@try {
			<section>
				<input id="adopted" defaultValue={props.value} />
				<GlobalBoom />
			</section>
		} @catch (err) {
			<p id="hydrated-caught">{'caught'}</p>
		}
	</main>
}
export function MountingBody(props) @{
	<main>
		@if (props.show) {
			@try {
				<section id="fresh">
					<link rel="stylesheet" href="/fresh-failed.css" precedence="failed-body" />
					<Boom bang={true} />
				</section>
			} @catch (err) {
				<p id="fresh-caught">{'caught'}</p>
			}
		}
	</main>
}
`;

describe.each([false, true])('a @try body that throws in an urgent render (dev=%s)', (dev) => {
	afterEach(() => {
		document.head
			.querySelectorAll('[data-precedence="failed-body"], link[href$="failed.css"]')
			.forEach((el) => el.remove());
		resetFloatResourceState();
	});

	it('commits none of a descendant’s queued work when its own update throws', () => {
		const c = loadCompiledFixtureSource(SOURCE, {
			id: `try-failed-body-ops-${dev}.tsrx`,
			mode: 'client',
			compileOptions: { dev, hmr: false },
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		let setState!: (next: { title: string; bang: boolean }) => void;
		try {
			flushSync(() =>
				root.render(c.LeafBody, { expose: (set: typeof setState) => (setState = set) }),
			);
			const leaf = container.querySelector('#leaf')!;
			flushSync(() => setState({ title: 'after', bang: true }));
			expect(container.querySelector('#leaf-caught')).not.toBeNull();
			expect(container.querySelector('#leaf')).toBeNull();
			expect(leaf.getAttribute('title')).toBe('before');
		} finally {
			root.unmount();
			container.remove();
		}
	});

	it('commits none of a hydrating body’s adoption writes when it throws', () => {
		const client = loadCompiledFixtureSource(SOURCE, {
			id: `try-failed-body-ops-${dev}.tsrx`,
			mode: 'client',
			compileOptions: { dev, hmr: false },
		});
		const server = loadCompiledFixtureSource(SOURCE, {
			id: `try-failed-body-ops-${dev}.tsrx`,
			mode: 'server',
			compileOptions: { dev, hmr: false },
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		(globalThis as any).__failedBodyBang = false;
		host.innerHTML = renderToString(server.HydratingBody, { value: 'server' }).html;
		const input = host.querySelector('#adopted') as HTMLInputElement;
		expect(input.getAttribute('value')).toBe('server');
		const records: MutationRecord[] = [];
		const observer = new MutationObserver((batch) => records.push(...batch));
		observer.observe(host, { subtree: true, attributes: true });
		const errors: unknown[] = [];
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		(globalThis as any).__failedBodyBang = true;
		const root = hydrateRoot(
			host,
			client.HydratingBody,
			{ value: 'client' },
			{
				onRecoverableError: (error) => errors.push(error),
			},
		);
		try {
			flushSync(() => {});
			records.push(...observer.takeRecords());
			expect(host.querySelector('#hydrated-caught')).not.toBeNull();
			// The failed body's adoption write never reached the server input.
			expect(input.getAttribute('value')).toBe('server');
			expect(records.some((r) => r.target === input)).toBe(false);
		} finally {
			(globalThis as any).__failedBodyBang = false;
			observer.disconnect();
			consoleError.mockRestore();
			root.unmount();
			host.remove();
		}
	});

	it('commits none of a hydrating render-phase update’s write when the body throws', () => {
		const client = loadCompiledFixtureSource(SOURCE, {
			id: `try-failed-body-ops-${dev}.tsrx`,
			mode: 'client',
			compileOptions: { dev, hmr: false },
		});
		const server = loadCompiledFixtureSource(SOURCE, {
			id: `try-failed-body-ops-${dev}.tsrx`,
			mode: 'server',
			compileOptions: { dev, hmr: false },
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		(globalThis as any).__failedBodyBang = false;
		host.innerHTML = renderToString(server.UpdatingBody, { value: 'server' }).html;
		const input = host.querySelector('#updating') as HTMLInputElement;
		const records: MutationRecord[] = [];
		const observer = new MutationObserver((batch) => records.push(...batch));
		observer.observe(host, { subtree: true, attributes: true });
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		(globalThis as any).__failedBodyBang = true;
		const root = hydrateRoot(
			host,
			client.UpdatingBody,
			{ value: 'server' },
			{
				onRecoverableError: () => {},
			},
		);
		try {
			flushSync(() => {});
			records.push(...observer.takeRecords());
			expect(host.querySelector('#updating-caught')).not.toBeNull();
			// The update's controlled write, queued for commit, never reached the input.
			expect(input.value).toBe('server');
			expect(input.getAttribute('value')).toBe('server');
			expect(records.some((r) => r.target === input)).toBe(false);
		} finally {
			(globalThis as any).__failedBodyBang = false;
			observer.disconnect();
			consoleError.mockRestore();
			root.unmount();
			host.remove();
		}
	});

	it('inserts no resource from a body that throws as its boundary mounts', () => {
		const c = loadCompiledFixtureSource(SOURCE, {
			id: `try-failed-body-ops-${dev}.tsrx`,
			mode: 'client',
			compileOptions: { dev, hmr: false },
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			flushSync(() => root.render(c.MountingBody, { show: false }));
			flushSync(() => root.render(c.MountingBody, { show: true }));
			expect(container.querySelector('#fresh-caught')).not.toBeNull();
			expect(container.querySelector('#fresh')).toBeNull();
			expect(
				document.head.querySelector('link[rel="stylesheet"][href="/fresh-failed.css"]'),
			).toBeNull();
		} finally {
			root.unmount();
			container.remove();
		}
	});

	// ErrorBoundary is the same catch-only boundary as a @try without @pending.
	it.each(['FailingBody', 'FailingBoundary'] as const)(
		'commits none of the failed body’s queued work (%s)',
		(component) => {
			const c = loadCompiledFixtureSource(SOURCE, {
				id: `try-failed-body-ops-${dev}.tsrx`,
				mode: 'client',
				compileOptions: { dev, hmr: false },
			});
			const container = document.createElement('div');
			document.body.appendChild(container);
			const root = createRoot(container);
			const records: MutationRecord[] = [];
			const observer = new MutationObserver((batch) => records.push(...batch));
			try {
				flushSync(() =>
					root.render(c[component], {
						title: 'before',
						sheet: '/kept.css',
						extra: false,
						bang: false,
					}),
				);
				const body = container.querySelector('#body')!;
				expect(body.getAttribute('title')).toBe('before');
				observer.observe(document, { subtree: true, childList: true, attributes: true });
				flushSync(() =>
					root.render(c[component], {
						title: 'after',
						sheet: '/failed.css',
						extra: true,
						bang: true,
					}),
				);
				records.push(...observer.takeRecords());
				expect(container.querySelector('#caught')).not.toBeNull();
				expect(container.querySelector('#body')).toBeNull();
				// The failed body's bag write never ran on the committed host.
				expect(body.getAttribute('title')).toBe('before');
				expect(records.some((r) => r.type === 'attributes' && r.target === body)).toBe(false);
				// Its new arm never landed.
				const added = records.flatMap((r) => [...r.addedNodes]);
				expect(added.some((n) => (n as Element).id === 'extra')).toBe(false);
				// Its stylesheet resource never joined the head. (A render-time preload
				// hint for it may, as React's does: hints insert when requested.)
				expect(
					document.head.querySelector('link[rel="stylesheet"][href="/failed.css"]'),
				).toBeNull();
			} finally {
				observer.disconnect();
				root.unmount();
				container.remove();
			}
		},
	);
});

// The other half: what the failed render was about to delete leaves with the
// body. Its slots have already let go of that content, so nothing else would
// run its cleanups, remove its portals or stop its queued updates.
const OUTGOING_SOURCE = `
import { createPortal, use, useEffect, useLayoutEffect, useState } from 'octane';
function Part(props) @{
	const { name, live } = props;
	useEffect(() => {
		live.add('effect ' + name);
		return () => live.delete('effect ' + name);
	}, []);
	<p
		ref={(el) => {
			if (el === null) return;
			live.add('ref ' + name);
			return () => live.delete('ref ' + name);
		}}
	>
		{name as string}
	</p>
}
function Failing(props) @{
	if (props.fails) throw new Error('failed');
	<i />
}
function Rethrow(props) @{
	if (props.err) throw new Error('the fallback failed');
	<i />
}
function If(props) @{
	<>
		@if (props.fails) {
			<Part {...props} name="new" />
		} @else {
			<Part {...props} name="old" />
		}
		<Failing {...props} />
	</>
}
function Rows(props) @{
	<>
		@for (const name of props.fails ? ['c', 'new', 'a'] : ['a', 'b', 'c']; key name) {
			<Part {...props} name={name} />
		}
		<Failing {...props} />
	</>
}
function Keyed(props) @{
	<>
		<Part key={String(props.fails)} {...props} name="old" />
		<Failing {...props} />
	</>
}
function Portal(props) @{
	const portal = props.fails ? null : createPortal(<Part {...props} name="old" />, props.target);
	<>
		{portal}
		<Failing {...props} />
	</>
}
function Nested(props) @{
	@try {
		<>
			{createPortal(<Part {...props} name="old" />, props.target)}
			<Failing {...props} />
		</>
	} @pending {
		<p>{'loading'}</p>
	}
}
function NestedCatch(props) @{
	<>
		@try {
			<>
				<Part {...props} name="old" />
				<Failing {...props} />
			</>
		} @catch (err) {
			<Part {...props} name="new" />
		}
		<Failing {...props} />
	</>
}
function FailingFallback(props) @{
	@try {
		<>
			<Part {...props} name="old" />
			<Failing {...props} />
		</>
	} @pending {
		<p>{'loading'}</p>
	} @catch (err) {
		<Rethrow err={err} />
	}
}
function Slow(props) @{
	const [left] = useState(props.left);
	props.set.step();
	if (left === 0) throw new Error('the fallback failed');
	<>
		<i />
		<Slow {...props} left={left - 1} />
	</>
}
function Field(props) @{
	const [value, setValue] = useState<any>('ready');
	props.set[props.name] = setValue;
	if (value instanceof Error) throw value;
	<Part {...props} name={value.then ? use(value) : value} />
}
function SlowFallback(props) @{
	@try {
		<Field {...props} name="first" />
	} @pending {
		<p>{'loading'}</p>
	} @catch (err) {
		<Slow {...props} left={3} />
	}
}
function Fields(props) @{
	@try {
		<>
			<Field {...props} name="first" />
			<Field {...props} name="second" />
		</>
	} @pending {
		<p>{'loading'}</p>
	}
}
function BadCleanup(props) @{
	const fail = () => {
		throw new Error('the cleanup failed');
	};
	useEffect(() => (props.cleanup === 'effect' ? fail : undefined), []);
	useLayoutEffect(() => (props.cleanup === 'layout effect' ? fail : undefined), []);
	<p ref={(el) => (props.cleanup === 'ref' && el !== null ? fail : undefined)}>{'old'}</p>
}
function Cleanup(props) @{
	<>
		@if (props.fails) {
			<i />
		} @else {
			<BadCleanup {...props} />
		}
		<Part {...props} name="beside" />
		<Failing {...props} />
	</>
}
function CleanupInTry(props) @{
	<>
		@try {
			@if (props.fails) {
				<i />
			} @else {
				<BadCleanup {...props} />
			}
		} @catch (err) {
			<p>{('inner: ' + err.message) as string}</p>
		}
		<Part {...props} name="beside" />
		<Failing {...props} />
	</>
}
function CleanupInPending(props) @{
	<>
		@try {
			@if (props.fails) {
				<i />
			} @else {
				<BadCleanup {...props} />
			}
		} @pending {
			<p>{'loading'}</p>
		} @catch (err) {
			<p>{('inner: ' + err.message) as string}</p>
		}
		<Part {...props} name="beside" />
		<Failing {...props} />
	</>
}
function CleanupInFailingCatch(props) @{
	@try {
		<>
			@if (props.fails) {
				<i />
			} @else {
				<BadCleanup {...props} />
			}
			<Failing {...props} />
		</>
	} @catch (err) {
		<Rethrow err={err} />
	}
}
function StayingCleanup(props) @{
	<>
		<BadCleanup {...props} />
		<Part {...props} name="beside" />
		<Failing {...props} />
	</>
}
function StayingCleanupInTry(props) @{
	<>
		@try {
			<StayingCleanup {...props} />
		} @catch (err) {
			<p>{('inner: ' + err.message) as string}</p>
		}
	</>
}
function CleanupInOwnTry(props) @{
	@try {
		<BadCleanup {...props} />
	} @catch (err) {
		<p>{('inner: ' + err.message) as string}</p>
	}
}
function RemovedTry(props) @{
	@if (props.fails) {
		<i />
	} @else {
		<CleanupInOwnTry {...props} />
	}
}
function RemovedRow(props) @{
	@for (const name of props.fails ? ['b'] : ['a', 'b']; key name) {
		@try {
			<BadCleanup cleanup={name === 'a' ? props.cleanup : null} />
		} @catch (err) {
			<p>{('inner: ' + err.message) as string}</p>
		}
	}
}
function RekeyedTry(props) @{
	<CleanupInOwnTry key={String(props.fails)} cleanup={props.fails ? null : props.cleanup} />
}
function ReplacedTry(props) @{
	if (props.fails) return 'gone ';
	@try {
		<BadCleanup {...props} />
	} @catch (err) {
		<p>{('inner: ' + err.message) as string}</p>
	}
}
function StayingCleanupInFailingCatch(props) @{
	@try {
		<StayingCleanup {...props} />
	} @catch (err) {
		<Rethrow err={err} />
	}
}
function CleanupInCatch(props) @{
	@try {
		<Failing {...props} />
	} @catch (err, reset) {
		props.set.reset = reset;
		<>
			<p>{('inner: ' + err.message + ' ') as string}</p>
			<BadCleanup {...props} />
		</>
	}
}
function CleanupInOwnPending(props) @{
	@try {
		<Field {...props} name="first" />
	} @pending {
		<BadCleanup {...props} />
	} @catch (err) {
		<p>{('inner: ' + err.message) as string}</p>
	}
}
function CleanupInBoth(props) @{
	@try {
		<StayingCleanup {...props} />
	} @catch (err) {
		<>
			<p>{('inner: ' + err.message + ' ') as string}</p>
			<BadCleanup {...props} />
		</>
	}
}
const contents = {
	If,
	Rows,
	Keyed,
	Portal,
	Nested,
	NestedCatch,
	FailingFallback,
	SlowFallback,
	Fields,
	Cleanup,
	CleanupInTry,
	CleanupInPending,
	CleanupInFailingCatch,
	StayingCleanup,
	StayingCleanupInTry,
	CleanupInOwnTry,
	RemovedTry,
	RemovedRow,
	RekeyedTry,
	ReplacedTry,
	StayingCleanupInFailingCatch,
	CleanupInCatch,
	CleanupInOwnPending,
	CleanupInBoth,
};
export function Page(props) @{
	const Content = contents[props.content];
	<main>
		@if (props.pending === null) {
			<Content {...props} />
		} @else if (props.pending) {
			@try {
				<Content {...props} />
			} @pending {
				<p>{'loading the page'}</p>
			} @catch (err) {
				<p>{('caught: ' + err.message) as string}</p>
			}
		} @else {
			@try {
				<Content {...props} />
			} @catch (err) {
				<p>{('caught: ' + err.message) as string}</p>
			}
		}
	</main>
}
`;

describe.each([false, true])('content a failing @try body was deleting (dev=%s)', (dev) => {
	function mountPage(content: string, pending: boolean | null, cleanup?: string, callbacks = true) {
		const { Page } = loadCompiledFixtureSource(OUTGOING_SOURCE, {
			id: `try-failed-body-outgoing-${dev}.tsrx`,
			mode: 'client',
			compileOptions: { dev, hmr: false },
		});
		const container = document.body.appendChild(document.createElement('div'));
		const target = document.body.appendChild(document.createElement('div'));
		const live = new Set<string>();
		const set: Record<string, (value: unknown) => void> = {};
		const caught: string[] = [];
		const uncaught: unknown[] = [];
		const options = {
			onCaughtError: (error: unknown) => caught.push((error as Error).message),
			onUncaughtError: (error: unknown) => uncaught.push(error),
		};
		const root = createRoot(container, callbacks ? options : undefined);
		return {
			live,
			set,
			caught,
			uncaught,
			text: () => container.textContent + target.textContent,
			render: (fails: boolean) =>
				root.render(Page, { content, pending, cleanup, live, set, target, fails }),
			remove() {
				root.unmount();
				container.remove();
				target.remove();
			},
		};
	}
	const updates = {
		flushSync: (update: () => void) => act(() => flushSync(update)),
		startTransition: (update: () => void) => act(() => startTransition(update)),
		async 'a transition in steps'(update: () => void) {
			// Each look at the clock uses up the time of a step.
			let now = 0;
			const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 10));
			try {
				startTransition(update);
				for (let i = 0; i < 20; i++) await new Promise((next) => setTimeout(next, 0));
			} finally {
				clock.mockRestore();
			}
			await act(() => {});
		},
	};

	it.each(['If', 'Rows', 'Keyed', 'Portal', 'Nested', 'NestedCatch'])(
		'is cleaned up with the body (%s)',
		async (content) => {
			for (const pending of [false, true])
				for (const [name, update] of Object.entries(updates)) {
					const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
					const page = mountPage(content, pending);
					try {
						await act(() => page.render(false));
						expect(page.live.size, how).toBeGreaterThan(1);
						await update(() => page.render(true));
						expect(page.text(), how).toBe('caught: failed');
						expect([...page.live], how).toEqual([]);
						expect(page.uncaught, how).toEqual([]);
					} finally {
						page.remove();
					}
				}
		},
	);

	it('is cleaned up when the fallback of an inner @try fails too', async () => {
		const page = mountPage('FailingFallback', true);
		try {
			await act(() => page.render(false));
			await act(() => startTransition(() => page.render(true)));
			expect(page.text()).toBe('caught: the fallback failed');
			expect([...page.live]).toEqual([]);
		} finally {
			page.remove();
		}
	});

	// The inner boundary took the errors of this content, but it leaves with the body.
	it.each([
		['effect', 'CleanupInTry'],
		['effect', 'CleanupInPending'],
		['ref', 'CleanupInTry'],
		['ref', 'CleanupInPending'],
	])(
		'passes an error of its %s cleanup on when its own @try leaves too (%s)',
		async (cleanup, content) => {
			for (const pending of [false, true])
				for (const [name, update] of Object.entries(updates)) {
					const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
					const page = mountPage(content, pending, cleanup);
					try {
						await act(() => page.render(false));
						await update(() => page.render(true));
						expect(page.text(), how).toBe('caught: the cleanup failed');
						expect(page.caught, how).toContain('the cleanup failed');
						expect([...page.live], how).toEqual([]);
						expect(page.uncaught, how).toEqual([]);
					} finally {
						page.remove();
					}
				}
		},
	);

	it.each(['effect', 'layout effect', 'ref'])(
		'reports the update’s error too when its %s cleanup throws',
		async (cleanup) => {
			for (const pending of [false, true])
				for (const [name, update] of Object.entries(updates)) {
					const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
					const page = mountPage('Cleanup', pending, cleanup);
					try {
						await act(() => page.render(false));
						await update(() => page.render(true));
						expect(page.text(), how).toBe('caught: the cleanup failed');
						expect(page.caught.sort(), how).toEqual(['failed', 'the cleanup failed']);
						expect(page.uncaught, how).toEqual([]);
					} finally {
						page.remove();
					}
				}
		},
	);

	// Its cleanup runs because the body leaves, not because the update removed it.
	it.each(
		['effect', 'layout effect', 'ref'].flatMap((cleanup) => [
			[cleanup, 'StayingCleanup', 'caught: the cleanup failed'],
			[cleanup, 'StayingCleanupInTry', 'inner: the cleanup failed'],
		]),
	)(
		'gives an error of the %s cleanup of content that was still there to the same @catch (%s)',
		async (cleanup, content, text) => {
			for (const pending of [false, true])
				for (const [name, update] of Object.entries(updates)) {
					const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
					const page = mountPage(content!, pending, cleanup);
					try {
						await act(() => page.render(false));
						await update(() => page.render(true));
						expect(page.text(), how).toBe(text);
						expect(page.caught.sort(), how).toEqual(['failed', 'the cleanup failed']);
						expect([...page.live], how).toEqual([]);
						expect(page.uncaught, how).toEqual([]);
					} finally {
						page.remove();
					}
				}
		},
	);

	it.each(['effect', 'layout effect', 'ref'])(
		'gives an error of its %s cleanup to the next @catch when its own one fails too',
		async (cleanup) => {
			for (const pending of [false, true])
				for (const [name, update] of Object.entries(updates)) {
					const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
					const page = mountPage('StayingCleanupInFailingCatch', pending, cleanup);
					try {
						await act(() => page.render(false));
						await update(() => page.render(true));
						expect(page.text(), how).toBe('caught: the cleanup failed');
						expect(page.caught, how).toContain('the cleanup failed');
						expect([...page.live], how).toEqual([]);
						expect(page.uncaught, how).toEqual([]);
					} finally {
						page.remove();
					}
				}
		},
	);

	it.each(['effect', 'layout effect', 'ref'])(
		'shows an error of the %s cleanup of the @catch content in the same @catch after a reset',
		async (cleanup) => {
			for (const pending of [false, true])
				for (const [name, update] of Object.entries(updates)) {
					const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
					const page = mountPage('CleanupInCatch', pending, cleanup);
					try {
						await act(() => page.render(true));
						expect(page.text(), how).toBe('inner: failed old');
						await update(() => {
							page.render(false);
							page.set.reset!(undefined);
						});
						expect(page.text(), how).toBe('inner: the cleanup failed old');
						expect(page.caught, how).toEqual(['failed', 'the cleanup failed']);
						expect(page.uncaught, how).toEqual([]);
					} finally {
						page.remove();
					}
				}
		},
	);

	it.each(['effect', 'layout effect', 'ref'])(
		'shows an error of the %s cleanup of the @pending content in the @catch beside it',
		async (cleanup) => {
			for (const pending of [false, true]) {
				const how = `${pending ? 'with' : 'without'} @pending`;
				const page = mountPage('CleanupInOwnPending', pending, cleanup);
				let arrive!: (value: string) => void;
				const data = new Promise<string>((resolve) => (arrive = resolve));
				try {
					await act(() => page.render(false));
					await act(() => flushSync(() => page.set.first!(data)));
					expect(page.text(), how).toContain('old');
					await act(async () => arrive('data'));
					expect(page.text(), how).toBe('inner: the cleanup failed');
					expect(page.caught, how).toEqual(['the cleanup failed']);
					expect(page.uncaught, how).toEqual([]);
				} finally {
					page.remove();
				}
			}
		},
	);

	// Each error builds the @catch content anew, so its own errors would never end.
	it.each(['effect', 'layout effect', 'ref'])(
		'doesn’t go in circles when a %s cleanup throws in the body and in the @catch',
		async (cleanup) => {
			for (const pending of [false, true])
				for (const [name, update] of Object.entries(updates)) {
					const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
					const page = mountPage('CleanupInBoth', pending, cleanup);
					try {
						await act(() => page.render(false));
						await update(() => page.render(true));
						expect(page.text(), how).toContain('inner: the cleanup failed');
						expect(page.caught.length, how).toBeLessThan(5);
						expect(page.uncaught, how).toEqual([]);
					} finally {
						page.remove();
					}
				}
		},
	);

	// The cleanup's error takes the place of the first one, and that of the old @catch content none.
	it.each(['effect', 'layout effect', 'ref'])(
		'logs what no @catch shows if a %s cleanup throws and there is no onCaughtError',
		async (cleanup) => {
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				for (const content of ['StayingCleanupInTry', 'CleanupInBoth'])
					for (const pending of [false, true])
						for (const [name, update] of Object.entries(updates)) {
							const how = `${content}, ${name}, ${pending ? 'with' : 'without'} @pending`;
							const page = mountPage(content, pending, cleanup, false);
							try {
								await act(() => page.render(false));
								logged.mockClear();
								await update(() => page.render(true));
								expect(page.text(), how).toContain('inner: the cleanup failed');
								const errors = logged.mock.calls.map(([error]) => (error as Error).message);
								// A layout effect cleanup of the body runs before the @catch content has its own.
								const second = content === 'CleanupInBoth' && cleanup !== 'layout effect';
								expect(errors, how).toEqual(second ? ['failed', 'the cleanup failed'] : ['failed']);
							} finally {
								page.remove();
							}
						}
			} finally {
				logged.mockRestore();
			}
		},
	);

	// Its own @catch leaves in the same commit, so it can't show anything any more.
	it.each(
		['effect', 'layout effect', 'ref'].flatMap((cleanup) =>
			['RemovedTry', 'RemovedRow', 'RekeyedTry', 'ReplacedTry'].map((content) => [
				cleanup,
				content,
			]),
		),
	)(
		'gives an error of the %s cleanup of a whole @try to the next one out (%s)',
		async (cleanup, content) => {
			for (const pending of [false, true])
				for (const [name, update] of Object.entries(updates)) {
					const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
					const page = mountPage(content!, pending, cleanup);
					try {
						await act(() => page.render(false));
						await update(() => page.render(true));
						expect(page.text(), how).toBe('caught: the cleanup failed');
						expect(page.caught, how).toEqual(['the cleanup failed']);
						expect(page.uncaught, how).toEqual([]);
					} finally {
						page.remove();
					}
				}
		},
	);

	it.each(['effect', 'layout effect', 'ref'])(
		'gives an error of a %s cleanup to the root when it unmounts',
		async (cleanup) => {
			const page = mountPage('CleanupInOwnTry', true, cleanup);
			await act(() => page.render(false));
			await act(() => page.remove());
			expect(page.uncaught).toEqual([new Error('the cleanup failed')]);
			expect(page.caught).toEqual([]);
		},
	);

	it('reports a failing inner fallback’s error too when a layout effect cleanup throws', async () => {
		for (const pending of [false, true])
			for (const [name, update] of Object.entries(updates)) {
				const how = `${name}, ${pending ? 'with' : 'without'} @pending`;
				const page = mountPage('CleanupInFailingCatch', pending, 'layout effect');
				try {
					await act(() => page.render(false));
					await update(() => page.render(true));
					expect(page.text(), how).toMatch(/^caught: the (fallback|cleanup) failed$/);
					expect(page.caught, how).toContain('the fallback failed');
					expect(page.uncaught, how).toEqual([]);
				} finally {
					page.remove();
				}
			}
	});

	it('doesn’t report an error whose fallback never showed', async () => {
		const page = mountPage('SlowFallback', null);
		// Each part of the fallback uses up the time of a step.
		let now = 0;
		const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
		page.set.step = () => (now += 10);
		try {
			await act(() => page.render(false));
			startTransition(() => page.set.first(new Error('failed')));
			for (let i = 0; i < 20; i++) await new Promise((next) => setTimeout(next, 0));
			await act(() => {});
			expect(page.caught).not.toContain('failed');
		} finally {
			clock.mockRestore();
			page.remove();
		}
	});

	it('doesn’t take the page with it when an earlier transition still waits', async () => {
		const page = mountPage('Fields', true);
		let arrive!: (value: string) => void;
		const data = new Promise<string>((resolve) => (arrive = resolve));
		try {
			await act(() => page.render(false));
			await act(() => startTransition(() => page.set.first(data)));
			expect(page.text()).toBe('readyready');
			await act(() => startTransition(() => page.set.second(new Error('second failed'))));
			expect(page.text()).toBe('caught: second failed');
			await act(async () => arrive('data'));
			expect(page.text()).toBe('caught: second failed');
			expect([...page.live]).toEqual([]);
			expect(page.uncaught).toEqual([]);
		} finally {
			page.remove();
		}
	});
});
