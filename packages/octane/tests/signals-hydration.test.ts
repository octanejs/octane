import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, flushSync, hydrateRoot, lazy, type Root } from 'octane';
import { condition } from 'octane/hydration';
import { renderToString } from 'octane/server';
import { createResource, createScope, query, type Scope } from 'octane/signals';
import { flushEffects } from './_helpers.js';
import { loadServerFixture } from './_server-fixture.js';
import {
	activateStreamedMarkup,
	collectReadableStream,
	deferred,
	resetStreamRuntimeGlobals,
} from './_server-stream.js';
import * as client from './_fixtures/signals-hydration.tsrx';

const server = loadServerFixture<typeof client>(
	'packages/octane/tests/_fixtures/signals-hydration.tsrx',
	{ compileOptions: {} },
);

describe('native signal server output and adoption', () => {
	let container: HTMLElement;
	let root: Root | undefined;
	const scopes: Scope[] = [];

	beforeEach(() => {
		container = document.createElement('div');
		document.body.appendChild(container);
	});

	afterEach(() => {
		root?.unmount();
		root = undefined;
		for (const scope of scopes) scope.dispose();
		scopes.length = 0;
		container.remove();
		resetStreamRuntimeGlobals();
		flushEffects();
	});

	function state$(scopeKey: string, initial = 'server') {
		const scope = createScope({ scopeKey });
		scopes.push(scope);
		return { scope, value$: scope.signal$('value', initial) };
	}

	it('starts watching only when hydration commits and stops after the last reader unmounts', () => {
		const scope = createScope({ scopeKey: 'watched-hydration' });
		scopes.push(scope);
		const log: string[] = [];
		const value$ = scope.signal$('value', 'Ada', {
			watched: () => {
				log.push('watch');
				return () => log.push('unwatch');
			},
		});
		const model = { scope, value$ };
		container.innerHTML = renderToString(server.SignalHydration, model).html;
		const output = container.querySelector('output');
		expect(output?.textContent).toBe('Ada');
		expect(log).toEqual([]);

		flushSync(() => {
			root = hydrateRoot(container, client.SignalHydration, model);
		});
		expect(container.querySelector('output')).toBe(output);
		expect(log).toEqual(['watch']);
		root.unmount();
		root = undefined;
		expect(log).toEqual(['watch', 'unwatch']);
		scope.dispose();
		expect(log).toEqual(['watch', 'unwatch']);
	});

	it('adopts the server value without rewinding live state or replacing focused hosts', () => {
		const model = state$('native-hydration-ready');
		container.innerHTML = renderToString(server.SignalHydration, model).html;
		const output = container.querySelector('output')!;
		const input = container.querySelector('input')!;
		input.value = 'typed before hydration';
		input.focus();
		input.setSelectionRange(2, 7);
		model.scope.set(model.value$, 'live');
		const observations: string[] = [];
		flushSync(() => {
			root = hydrateRoot(container, client.SignalHydration, {
				...model,
				log: (value: string) => observations.push(value),
			});
			expect(output.textContent).toBe('server');
			expect(model.scope.get(model.value$)).toBe('live');
		});
		expect(observations).toEqual(['server:server:live', 'live:live:live']);
		expect(container.querySelector('output')).toBe(output);
		expect(output.textContent).toBe('live');
		expect(container.querySelector('input')).toBe(input);
		expect(document.activeElement).toBe(input);
		expect(input.value).toBe('typed before hydration');
		expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7]);
	});

	for (const deferredIsland of [false, true]) {
		it(`preserves an early controlled-input edit during ${deferredIsland ? 'island' : 'root'} adoption`, async () => {
			const model = state$('native-controlled-' + deferredIsland, 'server value');
			const length$ = model.scope.derived$('length', () => String(model.value$.get().length));
			const when = condition(false);
			const Server = deferredIsland
				? server.DeferredControlledSignalHydration
				: server.ControlledSignalHydration;
			const Client = deferredIsland
				? client.DeferredControlledSignalHydration
				: client.ControlledSignalHydration;
			const props = { ...model, length$, when };
			container.innerHTML = renderToString(Server, props, { signalOwner: model.scope }).html;
			const input = container.querySelector('input')!;
			const output = container.querySelector('output')!;
			expect(output.textContent).toBe('Characters: 12');
			expect(output.title).toBe('12');
			input.value = 'entered before hydration';
			input.focus();
			input.setSelectionRange(4, 11);
			model.scope.set(model.value$, input.value);
			await act(() => {
				root = hydrateRoot(container, Client, props, { signalOwner: model.scope });
			});
			if (deferredIsland) {
				expect(output.textContent).toBe('Characters: 12');
				expect(output.title).toBe('12');
				await act(() => root!.render(Client, { ...props, when: condition(true) }));
			}
			expect(container.querySelector('input')).toBe(input);
			expect(container.querySelector('output')).toBe(output);
			expect(input.value).toBe('entered before hydration');
			expect(model.scope.get(model.value$)).toBe('entered before hydration');
			expect(output.textContent).toBe('Characters: 24');
			expect(output.title).toBe('24');
			expect(document.activeElement).toBe(input);
			expect([input.selectionStart, input.selectionEnd]).toEqual([4, 11]);
			await act(() => {
				input.value = 'typed after adoption';
				input.dispatchEvent(new Event('input', { bubbles: true }));
			});
			expect(model.scope.get(model.value$)).toBe('typed after adoption');
			expect(input.value).toBe('typed after adoption');
			expect(output.textContent).toBe('Characters: 20');
			expect(output.title).toBe('20');
		});
	}

	it('keeps strict and snapshot read channels of one node coherent during adoption', () => {
		const model = state$('native-hydration-channels', 'one');
		container.innerHTML = renderToString(server.ChannelsHydration, model).html;
		model.scope.set(model.value$, 'two');
		flushSync(() => {
			root = hydrateRoot(container, client.ChannelsHydration, model);
			expect(container.textContent).toBe('one/one');
		});
		expect(container.textContent).toBe('two/two');
	});

	it('rejects distinct server scope owners with the same key and equal values', () => {
		const first = state$('native-hydration-duplicate-owner', 'equal');
		const second = state$('native-hydration-duplicate-owner', 'equal');
		expect(() => renderToString(server.DuplicateOwnerHydration, { first, second })).toThrow(
			'Multiple data scopes claim native server key',
		);
	});

	it('keeps closing-script strings inert in the native seed sidecar', () => {
		const payload = '</script><script>globalThis.nativeSeedInjection = true</script><!--<script>';
		const model = state$('native-hydration-script-payload', payload);
		container.innerHTML = renderToString(server.SignalHydration, model).html;
		expect(container.querySelectorAll('script:not([type="application/json"])')).toHaveLength(0);
		model.scope.set(model.value$, 'live');
		flushSync(() => {
			root = hydrateRoot(container, client.SignalHydration, model);
			expect(container.querySelector('output')?.textContent).toBe(payload);
		});
		expect(container.querySelector('output')?.textContent).toBe('live');
		expect((globalThis as { nativeSeedInjection?: unknown }).nativeSeedInjection).toBeUndefined();
	});

	it('replays retained latest data while the strict resource read is pending', async () => {
		const model = state$('native-hydration-latest', 'a');
		const pending = deferred<string>();
		const load = query('native-hydration-latest-query', (key: string) =>
			key === 'a' ? Promise.resolve('ready-a') : pending.promise,
		);
		const resource$ = createResource(model.scope, 'resource', () =>
			load(model.scope.get(model.value$)),
		);
		await act(() => {});
		model.scope.set(model.value$, 'b');
		const props = { resource$, fallback: 'empty' };
		container.innerHTML = renderToString(server.LatestHydration, props).html;
		const output = container.querySelector('output');
		await act(() => pending.resolve('ready-b'));
		flushSync(() => {
			root = hydrateRoot(container, client.LatestHydration, props);
			expect(container.textContent).toBe('ready-a');
		});
		expect(container.querySelector('output')).toBe(output);
		expect(container.textContent).toBe('ready-b');
	});

	it('replays the authored latest fallback when the server had no retained value', async () => {
		const model = state$('native-hydration-empty-latest');
		const pending = deferred<string>();
		const load = query('native-hydration-empty-latest-query', () => pending.promise);
		const resource$ = createResource(model.scope, 'resource', () => load(undefined));
		const props = { resource$, fallback: 'empty' };
		container.innerHTML = renderToString(server.LatestHydration, props).html;
		await act(() => pending.resolve('ready'));
		flushSync(() => {
			root = hydrateRoot(container, client.LatestHydration, props);
			expect(container.textContent).toBe('empty');
		});
		expect(container.textContent).toBe('ready');
	});

	it('renders a pending snapshot without inventing a ready seed, and the client resolves it', async () => {
		const model = state$('native-hydration-pending-snapshot');
		const pending = deferred<string>();
		const load = query('native-hydration-pending-snapshot-query', () => pending.promise);
		const resource$ = createResource(model.scope, 'resource', () => load(undefined));
		const html = renderToString(server.SnapshotHydration, { resource$ }).html;
		// The pending state renders as it is, and the hydration snapshot carries
		// nothing for it, ready or otherwise.
		expect(html).toContain('<output>pending</output>');
		expect(html).not.toContain('data-octane-native-signals');
		container.innerHTML = html;
		const output = container.querySelector('output')!;
		await act(() => {
			root = hydrateRoot(container, client.SnapshotHydration, { resource$ });
		});
		expect(container.querySelector('output')).toBe(output);
		expect(output.textContent).toBe('pending');
		await act(() => pending.resolve('ready'));
		expect(container.querySelector('output')).toBe(output);
		expect(output.textContent).toBe('ready');
	});

	it('freshly mounts a pending native arm without replacing its adopted sibling', async () => {
		const model = state$('native-hydration-pending-arm', 'a');
		const old = deferred<string>();
		const load = query('native-hydration-pending-arm-query', (key: string) =>
			key === 'a' ? old.promise : Promise.resolve('ready-b'),
		);
		const resource$ = createResource(model.scope, 'resource', () =>
			load(model.scope.get(model.value$)),
		);
		const props = { ...model, resource$ };
		container.innerHTML = renderToString(server.NativeBoundaryHydration, props).html;
		const input = container.querySelector('input');
		const onCaughtError = vi.fn();
		model.scope.set(model.value$, 'b');
		await act(() => {
			root = hydrateRoot(container, client.NativeBoundaryHydration, props, { onCaughtError });
		});
		expect(container.querySelector('.resource')?.textContent).toBe('ready-b');
		expect(container.querySelector('input')).toBe(input);
		expect(container.querySelector('.caught')).toBeNull();
		expect(onCaughtError).not.toHaveBeenCalled();
		await act(() => old.resolve('obsolete-a'));
		expect(container.querySelector('.resource')?.textContent).toBe('ready-b');
	});

	it('retains an island historical frame until that island activates', async () => {
		const model = state$('native-hydration-island');
		const blocked = condition(false);
		const observations: string[] = [];
		const props = { ...model, when: blocked, log: (value: string) => observations.push(value) };
		container.innerHTML = renderToString(server.DeferredNativeHydration, props).html;
		const output = container.querySelector('output');
		const outside = container.querySelector('.outside');
		model.scope.set(model.value$, 'live');
		await act(() => {
			root = hydrateRoot(container, client.DeferredNativeHydration, props);
		});
		expect(output?.textContent).toBe('server');
		expect(observations).toEqual([]);
		await act(() =>
			root!.render(client.DeferredNativeHydration, { ...props, when: condition(true) }),
		);
		expect(container.querySelector('output')).toBe(output);
		expect(container.querySelector('.outside')).toBe(outside);
		expect(observations).toEqual(['server:server:live', 'live:live:live']);
		expect(output?.textContent).toBe('live');
	});

	it('scopes streamed ready values separately from shell data and live client demand', async () => {
		const model = state$('native-hydration-stream', 'a');
		const first = deferred<string>();
		const next = deferred<string>();
		const load = query('native-hydration-stream-query', (key: string) =>
			key === 'a' ? first.promise : next.promise,
		);
		const resource$ = createResource(model.scope, 'resource', () =>
			load(model.scope.get(model.value$)),
		);
		const props = { ...model, resource$ };
		const streaming = collectReadableStream(server.NativeBoundaryHydration, props);
		await Promise.resolve();
		first.resolve('streamed-a');
		const response = await streaming;
		expect(response.errors).toEqual([]);
		container.innerHTML = response.html;
		activateStreamedMarkup(container);
		const output = container.querySelector('.resource');
		model.scope.set(model.value$, 'b');
		const observations: string[] = [];
		flushSync(() => {
			root = hydrateRoot(container, client.NativeBoundaryHydration, {
				...props,
				resourceLog: (value: string) => observations.push(value),
			});
			expect(container.querySelector('.resource')).toBe(output);
			expect(output?.textContent).toBe('streamed-a');
		});
		expect(observations[0]).toBe('resource:streamed-a');
		await act(() => next.resolve('live-b'));
		expect(container.querySelector('.resource')?.textContent).toBe('live-b');
		expect(container.querySelector('.caught')).toBeNull();
	});

	describe('adoption release', () => {
		const quiet = () => {};

		function adoptedResource$(scopeKey: string, load: (key: string) => Promise<string>) {
			const model = state$(scopeKey, 'a');
			const fetch = query(scopeKey + '-query', load);
			const resource$ = createResource(model.scope, 'resource', () =>
				fetch(model.scope.get(model.value$)),
			);
			return { ...model, resource$ };
		}

		it('does not render a reader again when the live value equals the server value', async () => {
			const model = state$('native-release-unchanged');
			container.innerHTML = renderToString(server.AdoptedSection, { ...model, render: quiet }).html;
			const output = container.querySelector('output')!;
			const renders: string[] = [];
			flushSync(() => {
				root = hydrateRoot(container, client.AdoptedSection, {
					...model,
					render: (name: string) => renders.push(name),
				});
			});
			expect(renders).toEqual(['section:server', 'leaf']);
			expect(container.querySelector('output')).toBe(output);
			// The read moved to the live signal, so a later write still renders it.
			await act(() => model.scope.set(model.value$, 'live'));
			expect(renders).toEqual(['section:server', 'leaf', 'section:live', 'leaf']);
			expect(output.textContent).toBe('live');
		});

		it('renders a reader again when the live value differs from the server value', () => {
			const model = state$('native-release-changed');
			container.innerHTML = renderToString(server.AdoptedSection, { ...model, render: quiet }).html;
			const output = container.querySelector('output')!;
			model.scope.set(model.value$, 'live');
			const renders: string[] = [];
			flushSync(() => {
				root = hydrateRoot(container, client.AdoptedSection, {
					...model,
					render: (name: string) => renders.push(name),
				});
			});
			expect(renders).toEqual(['section:server', 'leaf', 'section:live', 'leaf']);
			expect(container.querySelector('output')).toBe(output);
			expect(output.textContent).toBe('live');
		});

		it('waits for a root suspension without retrying on its own rollback', async () => {
			const model = state$('native-release-root-suspended');
			container.innerHTML = renderToString(server.AdoptedAboveLeaf, {
				...model,
				Leaf: server.AdoptedLeaf,
				render: quiet,
			}).html;
			const output = container.querySelector('output')!;
			const leaf = deferred<{ default: typeof client.AdoptedLeaf }>();
			const renders: string[] = [];
			root = hydrateRoot(container, client.AdoptedAboveLeaf, {
				...model,
				Leaf: lazy(() => leaf.promise),
				render: (name: string) => renders.push(name),
			});
			// Rolling the attempt back releases the seeded read. The next attempt
			// adopts the same seed, so only the import can change the outcome.
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(renders).toEqual(['section:server']);
			expect(container.querySelector('output')).toBe(output);
			await act(() => leaf.resolve({ default: client.AdoptedLeaf }));
			expect(renders).toEqual(['section:server', 'section:server', 'leaf']);
			expect(container.querySelector('output')).toBe(output);
			expect(container.querySelector('i')?.textContent).toBe('leaf');
		});

		it('leaves a targeted binding to its own subscription after an unchanged release', async () => {
			const model = state$('native-release-binding');
			container.innerHTML = renderToString(server.AdoptedBinding, { ...model, render: quiet }).html;
			const output = container.querySelector('output')!;
			const renders: string[] = [];
			flushSync(() => {
				root = hydrateRoot(container, client.AdoptedBinding, {
					...model,
					render: (name: string) => renders.push(name),
				});
			});
			expect(renders).toEqual(['binding']);
			await act(() => model.scope.set(model.value$, 'live'));
			expect(output.textContent).toBe('live');
			// The binding updates its text alone; the component never read the signal.
			expect(renders).toEqual(['binding']);
		});

		it('does not render a query reader again when the live result equals the server result', async () => {
			const model = adoptedResource$('native-release-query', async (key) => 'ready-' + key);
			await act(() => {});
			container.innerHTML = renderToString(server.AdoptedResource, {
				resource$: model.resource$,
				render: quiet,
			}).html;
			const output = container.querySelector('output')!;
			const renders: string[] = [];
			const render = (name: string) => renders.push(name);
			flushSync(() => {
				root = hydrateRoot(container, client.AdoptedResource, {
					resource$: model.resource$,
					render,
				});
			});
			expect(renders).toEqual(['resource:ready-a']);
			expect(container.querySelector('output')).toBe(output);
			// A changed selection reaches the reader through its live subscription.
			await act(() => model.scope.set(model.value$, 'b'));
			expect(container.querySelector('output')?.textContent).toBe('ready-b');
			expect(renders.at(-1)).toBe('resource:ready-b');
		});

		it('renders a query reader again when the same selection has a newer live result', async () => {
			let loads = 0;
			const model = adoptedResource$('native-release-query-newer', async (key) => {
				loads++;
				return 'ready-' + key + '#' + loads;
			});
			await act(() => {});
			container.innerHTML = renderToString(server.AdoptedResource, {
				resource$: model.resource$,
				render: quiet,
			}).html;
			const output = container.querySelector('output')!;
			expect(output.textContent).toBe('ready-a#1');
			await act(() => model.scope.batch(() => model.resource$.retry()));
			expect(model.scope.get(model.resource$)).toBe('ready-a#2');
			const renders: string[] = [];
			flushSync(() => {
				root = hydrateRoot(container, client.AdoptedResource, {
					resource$: model.resource$,
					render: (name: string) => renders.push(name),
				});
			});
			expect(renders).toEqual(['resource:ready-a#1', 'resource:ready-a#2']);
			expect(container.querySelector('output')).toBe(output);
			expect(output.textContent).toBe('ready-a#2');
		});

		it('renders a query reader again when its live selection is still pending', async () => {
			const later = deferred<string>();
			let loads = 0;
			const model = adoptedResource$('native-release-query-pending', (key) =>
				++loads === 1 ? Promise.resolve('ready-' + key) : later.promise,
			);
			await act(() => {});
			container.innerHTML = renderToString(server.AdoptedResource, {
				resource$: model.resource$,
				render: quiet,
			}).html;
			await act(() => model.scope.batch(() => model.resource$.retry({ pending: true })));
			const renders: string[] = [];
			flushSync(() => {
				root = hydrateRoot(container, client.AdoptedResource, {
					resource$: model.resource$,
					render: (name: string) => renders.push(name),
				});
			});
			expect(renders).toEqual(['resource:ready-a']);
			await act(() => later.resolve('ready-a again'));
			expect(container.querySelector('output')?.textContent).toBe('ready-a again');
			expect(renders.at(-1)).toBe('resource:ready-a again');
		});
	});
});
