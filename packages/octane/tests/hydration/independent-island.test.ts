import { describe, expect, it, vi } from 'vitest';
import { compile } from 'octane/compiler';
import {
	bootstrapIndependentHydration,
	type IndependentHydrateActivationContext,
} from '../../src/hydration/independent-island.js';
import { hasPendingWork } from '../../src/internal/client.js';
import { flushSync, hydrateRoot } from '../../src/index.js';
import { renderToString } from '../../src/runtime.server.js';
import { createResource, createScope, query } from 'octane/signals';
import { evaluateCompiledFixtureCode } from '../_server-fixture.js';
import * as DomBindingIsland from '../../src/dom-binding-island.js';
import * as DomBindingPrograms from '../../src/dom-binding-program.js';
import * as DomBindingSignals from '../../src/dom-binding-signals.js';
import {
	formatDomBindingIslandRequest,
	HYDRATE_ISLAND_RENDERER_QUERY,
} from '../../src/compiler/dom-binding-request.js';
import {
	createIndependentHydrateManifest,
	serializeIndependentHydrateManifest,
	type IndependentHydrateManifestTemplate,
} from '../../src/independent-hydration-protocol.js';

function template(boundaryId: string): IndependentHydrateManifestTemplate {
	return {
		version: 1,
		boundaryId,
		exportName: 'default',
		captureSchema: [{ name: 'label', type: 'json' }],
		hookSeed: 2,
		idSeed: 3,
		signalSites: ['g:label'],
		parentDependencies: false,
	};
}

function island(templateId: string, instanceId: string, moduleId: string, label: string): Element {
	const wrapper = document.createElement('div');
	wrapper.setAttribute('data-octane-hydrate-id', instanceId);
	wrapper.setAttribute('data-octane-hydrate-when', 'interaction');
	wrapper.setAttribute('data-octane-hydrate-independent', '');
	const button = document.createElement('button');
	button.textContent = label;
	const sidecar = document.createElement('script');
	sidecar.type = 'application/json';
	sidecar.setAttribute('data-octane-independent', '');
	sidecar.textContent = serializeIndependentHydrateManifest(
		createIndependentHydrateManifest(template(templateId), [label], instanceId, 'build-1', {
			moduleId,
			styles: [`${moduleId}.css`],
		}),
	);
	wrapper.append(button, sidecar);
	return wrapper;
}

async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('independent hydration bootstrap', () => {
	// A draft typed before activation reaches the island's signal when its
	// control hands off, after the island adopted the server DOM, so nothing
	// differs from the server HTML and the captured command replays once the
	// controlled primary commits. A signal written before activation does the
	// same: the island hydrates the value the server rendered, from its
	// snapshot, and takes the newer one as an update, as React hydrates a
	// useSyncExternalStore value from getServerSnapshot.
	it.each(
		[false, true].flatMap((dev) =>
			(['handoff', 'live'] as const).flatMap((write) =>
				['ready', 'pending', 'removed'].map((primary) => ({ dev, primary, write })),
			),
		),
	)('replays commands after the controlled primary commits (%j)', async (variant) => {
		const { dev, primary, write } = variant;
		const source = `import { Hydrate, useLayoutEffect } from 'octane';
import { interaction } from 'octane/hydration';
import { draft$, send, wait, layout } from './actions';
export function App() @{
  <Hydrate independent when={interaction({ events: 'click' })}>
    <Content />
  </Hydrate>
}
function Content() @{
  wait();
  useLayoutEffect(layout, []);
    <section>
      <textarea data-draft value={draft$} />
      <button type="button" onClick={send}>Send</button>
      <output>{draft$}</output>
    </section>
}`;
		const file = '/project/src/ControlledWidget.tsrx';
		const scope = createScope({
			scopeKey: 'controlled-widget-' + dev + '-' + primary + '-' + write,
		});
		const draft$ = scope.signal$('draft', '');
		const sent: string[] = [];
		const sentTimeStamps: number[] = [];
		const sentAfterLayout: boolean[] = [];
		let committed = false;
		let waiting = primary !== 'ready';
		let waitStarted = false;
		let resume!: () => void;
		const ready = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const actions = {
			draft$,
			wait() {},
			layout() {
				committed = true;
			},
			send(event: MouseEvent) {
				sent.push(scope.get(draft$));
				sentTimeStamps.push(event.timeStamp);
				sentAfterLayout.push(committed);
				scope.set(draft$, '');
			},
		};
		const server = evaluateCompiledFixtureCode(
			compile(source, file, { mode: 'server', dev }).code,
			file,
			'server',
			{ './actions': actions },
		);
		const widget = evaluateCompiledFixtureCode(
			compile(source, file + '?octane-hydrate=0', { mode: 'client', dev }).code,
			file,
			'client',
			{
				'./actions': {
					...actions,
					wait() {
						waitStarted = true;
						if (waiting) throw ready;
					},
				},
			},
		);
		const host = document.createElement('main');
		host.innerHTML = renderToString(server.App, undefined, {
			signalOwner: scope,
			independentHydration: {
				buildId: 'controlled-widget-build',
				resolve: (moduleId) => ({ moduleId, styles: [] }),
			},
		}).html;
		document.body.append(host);
		let release!: () => void;
		const loaded = new Promise<void>((resolve) => {
			release = resolve;
		});
		const errors: unknown[] = [];
		const cleanup = bootstrapIndependentHydration(host, {
			buildId: 'controlled-widget-build',
			signalOwner: scope,
			loadStyles() {},
			async loadModule() {
				await loaded;
				return widget;
			},
			onError: (error) => errors.push(error),
		});
		try {
			const input = host.querySelector('textarea')!;
			input.value = 'entered before activation';
			if (write === 'live') scope.set(draft$, input.value);
			input.dispatchEvent(new InputEvent('input', { bubbles: true }));
			const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
			// The replayed command must still report when the user clicked.
			Object.defineProperty(click, 'timeStamp', { value: 12.5 });
			host.querySelector('button')!.dispatchEvent(click);
			release();
			await vi.waitFor(() => expect(waitStarted).toBe(true));
			if (primary !== 'ready') {
				expect(sent).toEqual([]);
				expect(committed).toBe(false);
				if (primary === 'removed') cleanup();
				waiting = false;
				resume();
				if (primary === 'removed') {
					await settle();
					expect(sent).toEqual([]);
					expect(committed).toBe(false);
					expect(errors).toEqual([]);
					return;
				}
			}
			await vi.waitFor(() => expect(sent).toEqual(['entered before activation']));
			expect(sentTimeStamps).toEqual([12.5]);
			await settle();
			expect(scope.get(draft$)).toBe('');
			expect(input.value).toBe('');
			expect(host.querySelector('textarea')).toBe(input);
			expect(host.querySelector('output')!.textContent).toBe('');
			expect(sentAfterLayout).toEqual([true]);
			expect(errors).toEqual([]);
		} finally {
			cleanup();
			scope.dispose();
			host.remove();
		}
	});

	it.each(
		[false, true].flatMap((dev) => ['ready', 'pending'].map((primary) => ({ dev, primary }))),
	)(
		'replays a captured click before a live click that arrives before the replay (%j)',
		async ({ dev, primary }) => {
			const source = `import { Hydrate, useState } from 'octane';
import { interaction } from 'octane/hydration';
import { choose, wait } from './actions';
export function App() @{
  <Hydrate independent when={interaction({ events: 'click' })}>
    <Options />
  </Hydrate>
}
function Options() @{
  wait();
  const [selected, setSelected] = useState('none');
  <section>
    <button type="button" data-option="A" onClick={(event) => { choose('A', event); setSelected('A'); }}>A</button>
    <button type="button" data-option="B" onClick={(event) => { choose('B', event); setSelected('B'); }}>B</button>
    <output>{selected as string}</output>
  </section>
}`;
			const file = '/project/src/ReplayOrderWidget.tsrx';
			const choices: Array<[string, number]> = [];
			let waiting = primary === 'pending';
			let resume!: () => void;
			const ready = new Promise<void>((resolve) => {
				resume = resolve;
			});
			const server = evaluateCompiledFixtureCode(
				compile(source, file, { mode: 'server', dev }).code,
				file,
				'server',
				{ './actions': { choose() {}, wait() {} } },
			);
			const widget = evaluateCompiledFixtureCode(
				compile(source, file + '?octane-hydrate=0', { mode: 'client', dev }).code,
				file,
				'client',
				{
					'./actions': {
						choose(option: string, event: MouseEvent) {
							choices.push([option, event.timeStamp]);
						},
						wait() {
							if (waiting) throw ready;
						},
					},
				},
			);
			const host = document.createElement('main');
			host.innerHTML = renderToString(server.App, undefined, {
				independentHydration: {
					buildId: 'replay-order-build',
					resolve: (moduleId) => ({ moduleId, styles: [] }),
				},
			}).html;
			document.body.append(host);
			const optionA = host.querySelector<HTMLButtonElement>('[data-option="A"]')!;
			const optionB = host.querySelector<HTMLButtonElement>('[data-option="B"]')!;
			const click = (target: HTMLElement, timeStamp: number) => {
				const event = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
				Object.defineProperty(event, 'timeStamp', { value: timeStamp });
				target.dispatchEvent(event);
			};
			// One real frame between the island commit and its post-paint replay.
			vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
				setTimeout(() => callback(performance.now()), 16),
			);
			let liveClicked = false;
			const choicesBeforeLiveClick: Array<[string, number]>[] = [];
			const errors: unknown[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'replay-order-build',
				loadStyles() {},
				async loadModule() {
					return {
						default(context: IndependentHydrateActivationContext) {
							const root = widget.default(context);
							// A click the browser queued while the activation task ran.
							setTimeout(() => {
								choicesBeforeLiveClick.push([...choices]);
								click(optionB, 20);
								liveClicked = true;
							}, 0);
							return root;
						},
					};
				},
				onError: (error) => errors.push(error),
			});
			try {
				click(optionA, 10);
				await vi.waitFor(() => expect(liveClicked).toBe(true));
				expect(choicesBeforeLiveClick).toEqual([[]]);
				if (primary === 'pending') {
					waiting = false;
					resume();
				}
				await vi.waitFor(() => expect(choices.length).toBeGreaterThan(0));
				await vi.waitFor(() => expect(hasPendingWork()).toBe(false));

				expect(choices).toEqual([
					['A', 10],
					['B', 20],
				]);
				expect(host.querySelector('[data-option="A"]')).toBe(optionA);
				expect(host.querySelector('output')!.textContent).toBe('B');
				// Once the replay drains, later clicks reach the hydrated handlers directly.
				click(optionA, 30);
				expect(choices.at(-1)).toEqual(['A', 30]);
				await vi.waitFor(() => expect(host.querySelector('output')!.textContent).toBe('A'));
				expect(errors).toEqual([]);
			} finally {
				vi.unstubAllGlobals();
				cleanup();
				host.remove();
			}
		},
	);

	it.each(
		[false, true].flatMap((dev) =>
			['template', 'tsx', 'return-tsrx', 'mapped'].map((authoring) => ({ dev, authoring })),
		),
	)(
		'activates a load widget without running its parent or loading an interaction sibling (%j)',
		async ({ dev, authoring }) => {
			const children = `<main>
  <Hydrate independent when={load()} children={renderChildren()}>
    <input data-draft defaultValue="server" />
    <button type="button" data-load onClick={() => choose('load')}>{readLabel(__octaneIndependentProps) as string}</button>
    <Hydrate independent when={interaction({ events: 'click' })}>
      <input data-nested-draft defaultValue="nested server" />
      <button type="button" data-nested onClick={() => choose('nested')}>Nested widget</button>
    </Hydrate>
  </Hydrate>
  <Hydrate independent when={interaction({ events: 'click' })}>
    <button type="button" data-interaction onClick={() => choose('interaction')}>Dormant widget</button>
  </Hydrate>
</main>`;
			const source = `import { Hydrate } from 'octane';
import { interaction, load } from 'octane/hydration';
import { choose, readLabel, renderChildren, renderShell } from './actions';
${authoring === 'template' ? `export function App() @{ renderShell(); const __octaneIndependentProps = 'Loaded widget'; ${children} }` : `export function App() { renderShell(); const __octaneIndependentProps = 'Loaded widget'; return ${authoring === 'mapped' ? `<div>{['x'].map((id) => <section key={id}>${children}</section>)}</div>` : children}; }`}
function Unrelated() {
  let __octaneIndependentProps = readLabel('unrelated');
  __octaneIndependentProps = 'unused';
  return null;
}`;
			const file = `/project/src/LoadWidget.${authoring === 'tsx' ? 'tsx' : 'tsrx'}`;
			const observations: string[] = [];
			const server = evaluateCompiledFixtureCode(
				compile(source, file, { mode: 'server', dev }).code,
				file,
				'server',
				{
					'./actions': {
						choose() {},
						renderShell() {
							observations.push('shell');
						},
						renderChildren() {
							observations.push('overwritten children');
							return null;
						},
						readLabel(label: string) {
							observations.push(label);
							return label;
						},
					},
				},
			);
			const choose = vi.fn();
			const compileWidget = (path: string) =>
				evaluateCompiledFixtureCode(
					compile(source, file + '?octane-hydrate=' + path, { mode: 'client', dev }).code,
					file,
					'client',
					{
						'./actions': {
							choose,
							readLabel: (label: string) => label,
							renderShell() {
								throw new Error('The widget must not run its lexical parent.');
							},
						},
					},
				);
			const widget = compileWidget('0');
			const nestedWidget = compileWidget('0.0');
			const host = document.createElement('div');
			host.innerHTML = renderToString(server.App, undefined, {
				independentHydration: {
					buildId: 'load-widget-test',
					resolve: (boundaryId) => ({
						moduleId: boundaryId,
						styles: [],
					}),
				},
			}).html;
			expect(observations).toEqual(['shell', 'overwritten children', 'Loaded widget']);
			document.body.append(host);
			const button = host.querySelector<HTMLButtonElement>('[data-load]')!;
			const input = host.querySelector<HTMLInputElement>('[data-draft]')!;
			input.value = 'edited before activation';
			const nestedButton = host.querySelector<HTMLButtonElement>('[data-nested]')!;
			const nestedInput = host.querySelector<HTMLInputElement>('[data-nested-draft]')!;
			nestedInput.value = 'nested edit before activation';
			const sibling = host.querySelector<HTMLButtonElement>('[data-interaction]')!;
			const loadManifest = JSON.parse(
				button.parentElement!.querySelector(':scope > script[data-octane-independent]')!
					.textContent!,
			);
			const nestedManifest = JSON.parse(
				nestedButton.parentElement!.querySelector('script[data-octane-independent]')!.textContent!,
			);
			const errors: unknown[] = [];
			let active = false;
			let nestedActive = false;
			const modules: string[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'load-widget-test',
				loadStyles() {},
				async loadModule(moduleId) {
					modules.push(moduleId);
					return {
						default(context: IndependentHydrateActivationContext) {
							const nested = moduleId === nestedManifest.moduleId;
							const root = (nested ? nestedWidget : widget).default(context);
							if (nested) nestedActive = true;
							else active = true;
							return root;
						},
					};
				},
				onError: (error) => errors.push(error),
			});
			try {
				await vi.waitFor(() => expect(active).toBe(true));
				expect(host.querySelector('[data-load]')).toBe(button);
				expect(host.querySelector('[data-draft]')).toBe(input);
				expect(input.value).toBe('edited before activation');
				expect(button.textContent).toBe('Loaded widget');
				expect(host.querySelector('[data-nested]')).toBe(nestedButton);
				expect(host.querySelector('[data-nested-draft]')).toBe(nestedInput);
				expect(nestedInput.value).toBe('nested edit before activation');
				expect(host.querySelector('[data-interaction]')).toBe(sibling);
				expect(modules).toEqual([loadManifest.moduleId]);
				button.click();
				expect(choose.mock.calls).toEqual([['load']]);
				nestedButton.click();
				await vi.waitFor(() => expect(nestedActive).toBe(true));
				// The nested click replays from the island's post-paint passive work.
				await vi.waitFor(() => expect(hasPendingWork()).toBe(false));
				expect(modules).toEqual([loadManifest.moduleId, nestedManifest.moduleId]);
				expect(choose.mock.calls).toEqual([['load'], ['nested']]);
				expect(host.querySelector('[data-nested]')).toBe(nestedButton);
				expect(host.querySelector('[data-nested-draft]')).toBe(nestedInput);
				expect(nestedInput.value).toBe('nested edit before activation');
				expect(errors).toEqual([]);
			} finally {
				cleanup();
				host.remove();
			}
		},
	);

	it.each(
		[false, true].flatMap((dev) => [
			{ dev, content: '<Reviews />', still: '' },
			// The part beside it shows the same in static text, which never needs it here.
			{ dev, content: '<Reviews />', still: '<Reviews />' },
			{ dev, content: '<button type="button" onClick={choose}>{title}</button>', still: '{title}' },
		]),
	)(
		'activates a widget whose nested part alone hydrates a same-module declaration (%j)',
		async ({ dev, content, still }) => {
			const source = `import { Hydrate } from 'octane';
import { load, never } from 'octane/hydration';
import { choose } from './actions';
const title = 'Reviews';
function Reviews() @{ <button type="button" onClick={choose}>Reviews</button> }
export function App() @{
  <Hydrate independent when={load()}>
    <section>
      <Hydrate when={load()}>${content}</Hydrate>
      <Hydrate when={load()}><p><Hydrate split={false} when={never()}>${still}</Hydrate></p></Hydrate>
    </section>
  </Hydrate>
}`;
			const file = '/project/src/NestedPart.tsrx';
			const choose = vi.fn();
			const evaluate = (query: string, mode: 'client' | 'server', modules = {}) =>
				evaluateCompiledFixtureCode(compile(source, file + query, { mode, dev }).code, file, mode, {
					'./actions': { choose },
					...modules,
				});
			const widget = evaluate('?octane-hydrate=0', 'client', {
				'./NestedPart.tsrx?octane-hydrate=0.0': evaluate('?octane-hydrate=0.0', 'client'),
				'./NestedPart.tsrx?octane-hydrate=0.1': evaluate('?octane-hydrate=0.1', 'client'),
			});
			const { App } = evaluate('', 'server');
			const host = document.createElement('div');
			host.innerHTML = renderToString(App, undefined, {
				independentHydration: {
					buildId: 'nested-part-test',
					resolve: (moduleId) => ({ moduleId, styles: [] }),
				},
			}).html;
			document.body.append(host);
			const button = host.querySelector('button')!;
			const errors: unknown[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'nested-part-test',
				loadStyles() {},
				loadModule: async () => widget,
				onError: (error) => errors.push(error),
			});
			try {
				await vi.waitFor(() => {
					button.click();
					expect(choose).toHaveBeenCalled();
				});
				expect(host.querySelector('button')).toBe(button);
				expect(errors).toEqual([]);
			} finally {
				cleanup();
				host.remove();
			}
		},
	);

	it('resumes an automatically loading widget after pausing its pending stylesheet', async () => {
		const host = document.createElement('main');
		const widget = island('widget', 'paused-load', 'widget.js', 'Waiting');
		widget.setAttribute('data-octane-hydrate-when', 'load');
		host.append(widget);
		document.body.append(host);
		let release!: () => void;
		const styles = new Promise<void>((resolve) => {
			release = resolve;
		});
		let stylesStarted = false;
		const modules: string[] = [];
		const cleanup = bootstrapIndependentHydration(host, {
			loadStyles() {
				stylesStarted = true;
				return styles;
			},
			async loadModule(moduleId) {
				modules.push(moduleId);
				return {
					default() {
						widget.querySelector('button')!.textContent = 'Ready';
					},
				};
			},
		});
		try {
			await vi.waitFor(() => expect(stylesStarted).toBe(true));
			cleanup.pause();
			release();
			await settle();
			expect(modules).toEqual([]);
			expect(widget.querySelector('button')!.textContent).toBe('Waiting');
			cleanup.resume();
			await vi.waitFor(() => expect(widget.querySelector('button')!.textContent).toBe('Ready'));
			expect(modules).toEqual(['widget.js']);
		} finally {
			release();
			cleanup();
			host.remove();
		}
	});

	it.each(['removed', 'disposed'])(
		'does not import an automatically loading widget retired while styles are pending (%s)',
		async (retirement) => {
			const host = document.createElement('main');
			const widget = island('widget', `retired-load-${retirement}`, 'widget.js', 'Waiting');
			widget.setAttribute('data-octane-hydrate-when', 'load');
			host.append(widget);
			document.body.append(host);
			let release!: () => void;
			const styles = new Promise<void>((resolve) => {
				release = resolve;
			});
			let stylesStarted = false;
			const modules: string[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				loadStyles() {
					stylesStarted = true;
					return styles;
				},
				async loadModule(moduleId) {
					modules.push(moduleId);
					return { default() {} };
				},
			});
			try {
				await vi.waitFor(() => expect(stylesStarted).toBe(true));
				if (retirement === 'removed') widget.remove();
				else cleanup();
				await settle();
				release();
				await settle();
				expect(modules).toEqual([]);
			} finally {
				release();
				cleanup();
				host.remove();
			}
		},
	);

	it('rejects a different build before loading styles or activating its HTML', async () => {
		const host = document.createElement('main');
		const widget = island('widget', 'foreign-build', 'widget.js', 'Original');
		host.append(widget);
		document.body.append(host);
		const load = vi.fn(async () => ({ default() {} }));
		const styles = vi.fn();
		const errors: unknown[] = [];
		const clean = bootstrapIndependentHydration(host, {
			buildId: 'another-build',
			loadStyles: styles,
			loadModule: load,
			onError: (error) => errors.push(error),
		});
		try {
			widget.querySelector('button')!.click();
			await settle();
			expect(errors.map(String)).toContain('Error: Independent Hydrate build identity mismatch.');
			expect(load).not.toHaveBeenCalled();
			expect(styles).not.toHaveBeenCalled();
			expect(widget.querySelector('button')!.textContent).toBe('Original');
		} finally {
			clean();
			host.remove();
		}
	});

	it('honors an authored click-only strategy instead of activating on unrelated pointer events', async () => {
		const host = document.createElement('main');
		const first = island('widget', 'click-only', 'widget.js', 'Start');
		first.setAttribute('data-octane-hydrate-interaction-events', 'click');
		host.append(first);
		document.body.append(host);
		const modules: string[] = [];
		const clean = bootstrapIndependentHydration(host, {
			loadStyles() {},
			async loadModule(id) {
				modules.push(id);
				return { default() {} };
			},
		});
		try {
			first
				.querySelector('button')!
				.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
			await settle();
			expect(modules).toEqual([]);
			first.querySelector('button')!.click();
			await vi.waitFor(() => expect(modules).toEqual(['widget.js']));
		} finally {
			clean();
			host.remove();
		}
	});

	it.each([false, true])(
		'routes a nested independent click without evaluating its parent (late metadata: %s)',
		async (late) => {
			const host = document.createElement('main');
			const parent = island('parent', `parent-${late}`, 'parent.js', 'Parent');
			const child = island('child', `child-${late}`, 'child.js', 'Child');
			const sidecar = child.querySelector('script')!;
			if (late) sidecar.remove();
			parent.append(child);
			host.append(parent);
			document.body.append(host);
			const modules: string[] = [];
			const clean = bootstrapIndependentHydration(host, {
				loadStyles() {},
				async loadModule(id) {
					modules.push(id);
					return {
						default({
							element,
							intents,
						}: {
							element: Element;
							intents: readonly { event: Event }[];
						}) {
							element.querySelector('button')!.textContent = intents
								.map(({ event }) => event.type)
								.join(',');
						},
					};
				},
			});
			try {
				child.querySelector('button')!.click();
				if (late) child.append(sidecar);
				await vi.waitFor(() => expect(child.querySelector('button')!.textContent).toBe('click'), {
					timeout: 150,
				});
				expect(modules).toEqual(['child.js']);
				expect(parent.firstElementChild!.textContent).toBe('Parent');
			} finally {
				clean();
				host.remove();
			}
		},
	);

	it('activates a later-streamed widget without loading its independent sibling', async () => {
		const host = document.createElement('main');
		document.body.append(host);
		const loads: string[] = [];
		const clean = bootstrapIndependentHydration(host, {
			loadStyles() {},
			async loadModule(moduleId) {
				loads.push(moduleId);
				return {
					default({ element }: { element: Element }) {
						element.querySelector('button')!.textContent = 'Active';
					},
				};
			},
		});
		try {
			const first = island('widget-a', 'late-a', 'a.js', 'Alpha');
			const second = island('widget-b', 'late-b', 'b.js', 'Beta');
			host.append(first, second);
			await settle();
			first.querySelector('button')!.click();
			await vi.waitFor(() => expect(first.querySelector('button')!.textContent).toBe('Active'), {
				timeout: 150,
			});
			expect(loads).toEqual(['a.js']);
			expect(second.querySelector('button')!.textContent).toBe('Beta');
		} finally {
			clean();
			host.remove();
		}
	});

	it('uses the click recorded before the streamed sidecar arrives without requiring another click', async () => {
		const host = document.createElement('main');
		document.body.append(host);
		const clean = bootstrapIndependentHydration(host, {
			loadStyles() {},
			async loadModule() {
				return {
					default({
						element,
						intents,
					}: {
						element: Element;
						intents: readonly { event: Event }[];
					}) {
						element.querySelector('button')!.textContent = intents
							.map(({ event }) => event.type)
							.join(',');
					},
				};
			},
		});
		try {
			const first = island('widget', 'early-click', 'widget.js', 'Start');
			const sidecar = first.querySelector('script')!;
			sidecar.remove();
			host.append(first);
			first.querySelector('button')!.click();
			first.append(sidecar);
			await vi.waitFor(() => expect(first.querySelector('button')!.textContent).toBe('click'), {
				timeout: 150,
			});
		} finally {
			clean();
			host.remove();
		}
	});

	it('retires a removed island and does not activate it when an outstanding module load finishes', async () => {
		const host = document.createElement('main');
		const first = island('widget', 'removed-before-load', 'widget.js', 'Start');
		host.append(first);
		document.body.append(host);
		let release!: (module: Record<string, unknown>) => void;
		const module = new Promise<Record<string, unknown>>((resolve) => {
			release = resolve;
		});
		let loading = false;
		let activated = false;
		const clean = bootstrapIndependentHydration(host, {
			loadStyles() {},
			loadModule() {
				loading = true;
				return module;
			},
		});
		try {
			first.querySelector('button')!.click();
			await vi.waitFor(() => expect(loading).toBe(true));
			first.remove();
			await settle();
			release({
				default() {
					activated = true;
				},
			});
			await settle();
			expect(activated).toBe(false);
		} finally {
			release({});
			clean();
			host.remove();
		}
	});

	it('unmounts an activated island when its boundary leaves the bootstrap scope', async () => {
		const host = document.createElement('main');
		const first = island('widget', 'removed-after-load', 'widget.js', 'Start');
		host.append(first);
		document.body.append(host);
		let mounted = false;
		let cleanups = 0;
		const clean = bootstrapIndependentHydration(host, {
			loadStyles() {},
			async loadModule() {
				return {
					default() {
						mounted = true;
						return {
							unmount() {
								cleanups++;
								mounted = false;
							},
						};
					},
				};
			},
		});
		try {
			first.querySelector('button')!.click();
			await vi.waitFor(() => expect(mounted).toBe(true));
			first.remove();
			await vi.waitFor(() => expect(mounted).toBe(false), { timeout: 150 });
			clean();
			expect(cleanups).toBe(1);
		} finally {
			clean();
			host.remove();
		}
	});

	it('does not import a retired widget when its pending stylesheet finishes', async () => {
		const host = document.createElement('main');
		const first = island('widget', 'removed-before-styles', 'widget.js', 'Start');
		host.append(first);
		document.body.append(host);
		let release!: () => void;
		const styles = new Promise<void>((resolve) => {
			release = resolve;
		});
		const modules: string[] = [];
		const clean = bootstrapIndependentHydration(host, {
			loadStyles: () => styles,
			async loadModule(id) {
				modules.push(id);
				return { default() {} };
			},
		});
		try {
			first.querySelector('button')!.click();
			await settle();
			first.remove();
			await settle();
			release();
			await settle();
			expect(modules).toEqual([]);
		} finally {
			release();
			clean();
			host.remove();
		}
	});

	it('preserves an active widget moved within the scope and stops watching after cleanup', async () => {
		const host = document.createElement('main');
		const destination = document.createElement('section');
		const first = island('widget', 'move-within-scope', 'widget.js', 'Start');
		host.append(first, destination);
		document.body.append(host);
		let mounted = false;
		const modules: string[] = [];
		const clean = bootstrapIndependentHydration(host, {
			loadStyles() {},
			async loadModule(id) {
				modules.push(id);
				return {
					default() {
						mounted = true;
						return {
							unmount() {
								mounted = false;
							},
						};
					},
				};
			},
		});
		try {
			first.querySelector('button')!.click();
			await vi.waitFor(() => expect(mounted).toBe(true));
			destination.append(first);
			await settle();
			expect(mounted).toBe(true);
			expect(modules).toEqual(['widget.js']);
			clean();
			expect(mounted).toBe(false);
			const late = island('late', 'after-cleanup', 'late.js', 'Late');
			destination.append(late);
			await settle();
			late.querySelector('button')!.click();
			await settle();
			expect(modules).toEqual(['widget.js']);
		} finally {
			clean();
			host.remove();
		}
	});

	it('waits for a streamed sidecar body while retaining all discrete early clicks', async () => {
		const host = document.createElement('main');
		document.body.append(host);
		const errors: unknown[] = [];
		const clean = bootstrapIndependentHydration(host, {
			loadStyles() {},
			onError(error) {
				errors.push(error);
			},
			async loadModule() {
				return {
					default({
						element,
						intents,
					}: {
						element: Element;
						intents: readonly { event: Event }[];
					}) {
						element.querySelector('button')!.textContent = intents
							.map(({ event }) => event.type)
							.join(',');
					},
				};
			},
		});
		try {
			const first = island('widget', 'later-sidecar-body', 'widget.js', 'Start');
			const sidecar = first.querySelector('script')!;
			const manifest = sidecar.textContent;
			sidecar.textContent = '';
			host.append(first);
			await settle();
			first.querySelector('button')!.click();
			first.querySelector('button')!.click();
			first.querySelector('button')!.click();
			sidecar.textContent = manifest;
			await vi.waitFor(() =>
				expect(first.querySelector('button')!.textContent).toBe('click,click,click'),
			);
			expect(errors).toEqual([]);
		} finally {
			clean();
			host.remove();
		}
	});

	it.each([false, true])(
		'renders and activates a widget that reads globals (dev=%s)',
		async (dev) => {
			// The widget's `Number` is a local, although `parse` reads the global.
			const source = `import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import { choose } from './actions';
export const parse = (value) => Number(value);
export function App() @{
  const Number = 'local';
  <Hydrate independent when={load()}>
    <button type="button" onClick={() => choose(window.String(Number), typeof undeclared)}>{Math.max(1, 2) + Number}</button>
  </Hydrate>
}`;
			const file = '/project/src/Globals.tsrx';
			const choose = vi.fn();
			const evaluate = (query: string, mode: 'client' | 'server') =>
				evaluateCompiledFixtureCode(compile(source, file + query, { mode, dev }).code, file, mode, {
					'./actions': { choose },
				});
			const { App } = evaluate('', 'server');
			const host = document.createElement('div');
			host.innerHTML = renderToString(App, undefined, {
				independentHydration: {
					buildId: 'globals-test',
					resolve: (moduleId) => ({ moduleId, styles: [] }),
				},
			}).html;
			document.body.append(host);
			const button = host.querySelector('button')!;
			const errors: unknown[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'globals-test',
				loadStyles() {},
				loadModule: async () => evaluate('?octane-hydrate=0', 'client'),
				onError: (error) => errors.push(error),
			});
			try {
				await vi.waitFor(() => {
					button.click();
					expect(choose).toHaveBeenCalledWith('local', 'undefined');
				});
				expect(host.querySelector('button')).toBe(button);
				expect(button.textContent).toBe('2local');
				expect(errors).toEqual([]);
			} finally {
				cleanup();
				host.remove();
			}
		},
	);

	it('loads styles then only the interacted module and passes decoded captures', async () => {
		const first = island('widget-a', 'instance-a', 'a.js', 'Alpha');
		const second = island('widget-b', 'instance-b', 'b.js', 'Beta');
		document.body.append(first, second);
		const order: string[] = [];
		let clicks = 0;
		first.querySelector('button')!.addEventListener('click', () => clicks++);
		const clean = bootstrapIndependentHydration(document, {
			async loadStyles(styles) {
				order.push(`styles:${styles.join(',')}`);
			},
			async loadModule(moduleId) {
				order.push(`module:${moduleId}`);
				return {
					default(context: {
						captures: readonly unknown[];
						intents: ReadonlyArray<{ event: Event }>;
					}) {
						const before = context.intents.length;
						const button = first.querySelector('button')!;
						button.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
						for (const intent of context.intents) {
							button.dispatchEvent(
								new MouseEvent(intent.event.type, { bubbles: true, composed: true }),
							);
						}
						order.push(`activate:${context.captures[0]}:${before}:${context.intents.length}`);
					},
				};
			},
		});

		expect(order).toEqual([]);
		first
			.querySelector('button')!
			.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
		await settle();
		expect(order).toEqual(['styles:a.js.css', 'module:a.js', 'activate:Alpha:1:1']);
		expect(clicks).toBe(2);
		expect(order).not.toContain('module:b.js');

		clean();
		first.remove();
		second.remove();
	});

	// An island whose only child is a zero-argument binding view activates
	// through that view's own program; any other child keeps the renderer.
	it.each([false, true].flatMap((dev) => [true, false].map((bindings) => ({ dev, bindings }))))(
		'selects the island activator from its child view module (%j)',
		async ({ dev, bindings }) => {
			const app = `import { Hydrate } from 'octane';
import { interaction } from 'octane/hydration';
import { Counter } from './Counter.tsrx';
export function App() @{
  <main>
    <Hydrate independent when={interaction({ events: 'click' })}>
      <Counter />
    </Hydrate>
  </main>
}`;
			const counter = `import { useLayoutEffect } from 'octane';
import { count$, mounted } from './state';
export function Counter() @{
  ${bindings ? "'use dom bindings';" : ''}
  useLayoutEffect(() => mounted(), []);
  <section>
    <button type="button" onClick={() => count$.set((count) => count + 1)}>{count$}</button>
    @if (count$.get() > 2) {
      <p>many</p>
    }
  </section>
}`;
			const appFile = '/project/src/App.tsrx';
			const counterFile = '/project/src/Counter.tsrx';
			const scope = createScope({ scopeKey: `binding-island-${dev}-${bindings}` });
			const count$ = scope.signal$('count', 1);
			const mounted = vi.fn();
			const state = { './state': { count$, mounted } };
			const counterServer = evaluateCompiledFixtureCode(
				compile(counter, counterFile, { mode: 'server', dev }).code,
				counterFile,
				'server',
				state,
			);
			const server = evaluateCompiledFixtureCode(
				compile(app, appFile, { mode: 'server', dev }).code,
				appFile,
				'server',
				{ './Counter.tsrx': counterServer },
			);
			// Resolve the island's module requests exactly as a bundler would.
			const islandRequest = formatDomBindingIslandRequest('./Counter.tsrx', {
				exportName: 'Counter',
				host: appFile,
				boundary: '0',
			});
			const rendererRequest = `./App.tsrx?octane-hydrate=0&${HYDRATE_ISLAND_RENDERER_QUERY}=1`;
			const clientModule = (
				source: string,
				id: string,
				modules: Record<string, Record<string, unknown>>,
			) =>
				evaluateCompiledFixtureCode(
					compile(source, id, { mode: 'client', dev }).code,
					id,
					'client',
					modules,
				);
			const selected = clientModule(
				counter,
				counterFile + islandRequest.slice('./Counter.tsrx'.length),
				bindings
					? {
							'./Counter.tsrx?octane-bindings=Counter': clientModule(
								counter,
								counterFile + '?octane-bindings=Counter',
								{
									...state,
									'octane/dom-binding-program': DomBindingPrograms,
									'octane/dom-binding-signals': DomBindingSignals,
								},
							),
							'octane/dom-binding-island': DomBindingIsland,
						}
					: {
							[rendererRequest]: clientModule(
								app,
								appFile + rendererRequest.slice('./App.tsrx'.length),
								{ './Counter.tsrx': clientModule(counter, counterFile, state) },
							),
						},
			);
			const entry = clientModule(app, appFile + '?octane-hydrate=0', { [islandRequest]: selected });
			const host = document.createElement('div');
			host.innerHTML = renderToString(server.App, undefined, {
				signalOwner: scope,
				independentHydration: {
					buildId: 'binding-island-build',
					resolve: (moduleId) => ({ moduleId, styles: [] }),
				},
			}).html;
			document.body.append(host);
			const serverButton = host.querySelector('button')!;
			const island = host.querySelector('[data-octane-hydrate-id]')!;
			// The island announces its first commit once its mount effects have run,
			// before captured input replays into it.
			const hydrated: Array<{ target: EventTarget | null; mounted: number; count: number }> = [];
			host.addEventListener('octane:hydrated', (event) =>
				hydrated.push({
					target: event.target,
					mounted: mounted.mock.calls.length,
					count: scope.get(count$),
				}),
			);
			const errors: unknown[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'binding-island-build',
				signalOwner: scope,
				loadStyles() {},
				loadModule: async () => entry,
				onError: (error) => errors.push(error),
			});
			try {
				serverButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
				await vi.waitFor(() => expect(scope.get(count$)).toBe(2));
				await vi.waitFor(() => expect(mounted).toHaveBeenCalledOnce());
				expect(host.querySelector('button')).toBe(serverButton);
				await vi.waitFor(() => expect(serverButton.textContent).toBe('2'));
				serverButton.click();
				await vi.waitFor(() => expect(host.querySelector('p')?.textContent).toBe('many'));
				expect(serverButton.textContent).toBe('3');
				expect(hydrated).toEqual([{ target: island, mounted: 1, count: 1 }]);
				expect(errors).toEqual([]);
			} finally {
				cleanup();
				scope.dispose();
				host.remove();
			}
		},
	);

	// A view whose first preparation suspends keeps the server DOM, which has
	// no listeners yet. Input captured before activation and input that arrives
	// before the data both wait for that commit, then replay in order. An island
	// disposed before it commits drops that input instead. When the client's
	// data differs from the server's, a template island's server text does not
	// match: the island renders on the client, and input captured for the
	// server DOM it discarded is dropped, as React drops replays for a
	// client-rendered boundary. A binding island applies the client's data to
	// the server DOM it adopted, so its input still replays.
	it.each(
		[false, true].flatMap((dev) => [
			...[true, false].flatMap((bindings) =>
				[false, true].map((disposed) => ({ dev, bindings, disposed, data: 'server' })),
			),
			...[true, false].map((bindings) => ({ dev, bindings, disposed: false, data: 'client' })),
		]),
	)(
		'replays input that reaches an island while its first render is pending (%j)',
		async ({ dev, bindings, disposed, data }) => {
			const app = `import { Hydrate } from 'octane';
import { interaction } from 'octane/hydration';
import { Answer } from './Answer.tsrx';
export function App() @{
  <main>
    <Hydrate independent when={interaction({ events: 'click' })}>
      <Answer />
    </Hydrate>
  </main>
}`;
			const answer = `import { answer$, log } from './state';
export function Answer() @{
  ${bindings ? "'use dom bindings';" : ''}
  <section>
    <p>{answer$.get() as string}</p>
    <button type="button" data-first onClick={() => log('first')}>first</button>
    <button type="button" data-second onClick={() => log('second')}>second</button>
  </section>
}`;
			const appFile = '/project/src/App.tsrx';
			const answerFile = '/project/src/Answer.tsrx';
			const variant = `${dev}-${bindings}-${disposed}-${data}`;
			const scope = createScope({ scopeKey: `pending-binding-island-${variant}` });
			const events: string[] = [];
			const log = (event: string) => events.push(event);
			let resolveClient!: (value: string) => void;
			const clientAnswer = new Promise<string>((resolve) => {
				resolveClient = resolve;
			});
			const loadServer = query(`pending-island-server-${variant}`, (_argument: undefined) =>
				Promise.resolve('server'),
			);
			const loadClient = query(
				`pending-island-client-${variant}`,
				(_argument: undefined) => clientAnswer,
			);
			const serverState = {
				'./state': { answer$: createResource(scope, 'server', () => loadServer(undefined)), log },
			};
			const clientState = {
				'./state': { answer$: createResource(scope, 'client', () => loadClient(undefined)), log },
			};
			const answerServer = evaluateCompiledFixtureCode(
				compile(answer, answerFile, { mode: 'server', dev }).code,
				answerFile,
				'server',
				serverState,
			);
			const server = evaluateCompiledFixtureCode(
				compile(app, appFile, { mode: 'server', dev }).code,
				appFile,
				'server',
				{ './Answer.tsrx': answerServer },
			);
			const islandRequest = formatDomBindingIslandRequest('./Answer.tsrx', {
				exportName: 'Answer',
				host: appFile,
				boundary: '0',
			});
			const rendererRequest = `./App.tsrx?octane-hydrate=0&${HYDRATE_ISLAND_RENDERER_QUERY}=1`;
			const clientModule = (
				source: string,
				id: string,
				modules: Record<string, Record<string, unknown>>,
			) =>
				evaluateCompiledFixtureCode(
					compile(source, id, { mode: 'client', dev }).code,
					id,
					'client',
					modules,
				);
			const selected = clientModule(
				answer,
				answerFile + islandRequest.slice('./Answer.tsrx'.length),
				bindings
					? {
							'./Answer.tsrx?octane-bindings=Answer': clientModule(
								answer,
								answerFile + '?octane-bindings=Answer',
								{
									...clientState,
									'octane/dom-binding-program': DomBindingPrograms,
									'octane/dom-binding-signals': DomBindingSignals,
								},
							),
							'octane/dom-binding-island': DomBindingIsland,
						}
					: {
							[rendererRequest]: clientModule(
								app,
								appFile + rendererRequest.slice('./App.tsrx'.length),
								{ './Answer.tsrx': clientModule(answer, answerFile, clientState) },
							),
						},
			);
			const entry = clientModule(app, appFile + '?octane-hydrate=0', { [islandRequest]: selected });
			const render = () =>
				renderToString(server.App, undefined, {
					signalOwner: scope,
					independentHydration: {
						buildId: 'pending-island-build',
						resolve: (moduleId) => ({ moduleId, styles: [] }),
					},
				}).html;
			// The server's data settles before it renders the island.
			render();
			await settle();
			const host = document.createElement('div');
			host.innerHTML = render();
			document.body.append(host);
			const first = host.querySelector<HTMLButtonElement>('[data-first]')!;
			const second = host.querySelector<HTMLButtonElement>('[data-second]')!;
			expect(host.querySelector('p')!.textContent).toBe('server');
			// The island announces only the commit that makes it live.
			let hydrated = 0;
			host.addEventListener('octane:hydrated', () => hydrated++);
			const errors: unknown[] = [];
			let loaded = 0;
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'pending-island-build',
				signalOwner: scope,
				loadStyles() {},
				loadModule: async () => {
					loaded++;
					return entry;
				},
				onError: (error) => errors.push(error),
			});
			try {
				first.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
				await vi.waitFor(() => expect(loaded).toBe(1));
				await settle();
				// Activated, still waiting for the client's data.
				second.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
				await settle();
				expect(events).toEqual([]);
				expect(hydrated).toBe(0);
				if (disposed) {
					cleanup();
					resolveClient(data);
					await settle();
					await settle();
					expect(events).toEqual([]);
					expect(hydrated).toBe(0);
					expect(errors).toEqual([]);
					return;
				}
				resolveClient(data);
				if (data === 'client' && !bindings) {
					await vi.waitFor(() => expect(host.querySelector('[data-first]')).not.toBe(first));
					await vi.waitFor(() => expect(hasPendingWork()).toBe(false));
					expect(host.querySelector('p')!.textContent).toBe('client');
					expect(first.isConnected).toBe(false);
					expect(events).toEqual([]);
					expect(hydrated).toBe(1);
					host.querySelector<HTMLButtonElement>('[data-first]')!.click();
					expect(events).toEqual(['first']);
					return;
				}
				await vi.waitFor(() => expect(events).toEqual(['first', 'second']));
				expect(hydrated).toBe(1);
				expect(host.querySelector('p')!.textContent).toBe(data);
				expect(host.querySelector('[data-first]')).toBe(first);
				first.click();
				expect(events).toEqual(['first', 'second', 'first']);
				expect(errors).toEqual([]);
			} finally {
				cleanup();
				scope.dispose();
				host.remove();
			}
		},
	);

	it.each(
		[false, true].flatMap((dev) => [
			{ dev, unused: 'const Unused = memo(Counter);', sibling: '' },
			{
				dev,
				unused: 'const Unused = [Counter, Note];\nconst AlsoUnused = memo(Note);',
				sibling: '<Hydrate when={load()}><Note /></Hydrate>',
			},
		]),
	)(
		'activates without the page module when an unused constant reads its component (%j)',
		async ({ dev, unused, sibling }) => {
			const source = `import { Hydrate, memo, useState } from 'octane';
import { interaction, load } from 'octane/hydration';
function Counter() @{
  const [count, setCount] = useState(0);
  <button type="button" onClick={() => setCount(count + 1)}>{count as string}</button>
}
function Note() @{ <p>note</p> }
${unused}
export function App() @{
  <main>
    <Hydrate independent when={interaction({ events: 'click' })}><Counter /></Hydrate>
    ${sibling}
  </main>
}`;
			const file = '/project/src/Page.tsrx';
			// The page module has to build, but nothing loads it.
			expect(compile(source, file, { mode: 'client', dev }).diagnostics).toEqual([]);
			const { App } = evaluateCompiledFixtureCode(
				compile(source, file, { mode: 'server', dev }).code,
				file,
				'server',
				undefined,
			);
			const widget = evaluateCompiledFixtureCode(
				compile(source, file + '?octane-hydrate=0', { mode: 'client', dev }).code,
				file,
				'client',
				undefined,
			);
			const host = document.createElement('div');
			host.innerHTML = renderToString(App, undefined, {
				independentHydration: {
					buildId: 'unused-constant-build',
					resolve: (moduleId) => ({ moduleId, styles: [] }),
				},
			}).html;
			document.body.append(host);
			const button = host.querySelector('button')!;
			const errors: unknown[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'unused-constant-build',
				loadStyles() {},
				loadModule: async () => widget,
				onError: (error) => errors.push(error),
			});
			try {
				expect(button.textContent).toBe('0');
				button.click();
				await vi.waitFor(() => expect(button.textContent).toBe('1'));
				button.click();
				await vi.waitFor(() => expect(button.textContent).toBe('2'));
				expect(host.querySelector('button')).toBe(button);
				expect(errors).toEqual([]);
			} finally {
				cleanup();
				host.remove();
			}
		},
	);

	const evaluatePage = (source: string, query: string, mode: 'client' | 'server', dev: boolean) =>
		evaluateCompiledFixtureCode(
			compile(source, '/project/src/Page.tsrx' + query, { mode, dev }).code,
			'/project/src/Page.tsrx',
			mode,
			undefined,
		);

	it.each(
		[true, false].flatMap((dev) =>
			[
				[
					'a namespace lists its component',
					'namespace Registry { export const all = [Counter]; }',
					'<p>{Registry.all.length as string}</p>',
				],
				[
					'an enum in a component reads its component',
					'function Size() @{ enum Max { Last = [Counter].length } <p>{Max.Last as string}</p> }',
					'<Size />',
				],
				[
					'an unused default value reads its component',
					'class Entry { constructor(readonly view: unknown = Counter) {} }',
					'<p>{(new Entry(null).view === null) as string}</p>',
				],
				[
					'its component reads a namespace later',
					`namespace Labels { export const missing = () => 'missing'; }
function Late() @{ <i onClick={() => Labels.missing()}><Counter /></i> }`,
					'<p>later</p>',
					'<Late />',
				],
				[
					'an enum in it reads a function of the page later',
					'function total() { return 1; }',
					'<p>{total() as string}</p>',
					`<i onDoubleClick={(event) => { enum Max { Last = total() } event.currentTarget.title = Max.Last; }}><Counter /></i>`,
				],
			].map(([kind, declaration, page, part = '<Counter />']) => ({
				kind,
				dev,
				declaration,
				page,
				part,
			})),
		),
	)(
		'activates without the page module when $kind (dev: $dev)',
		async ({ dev, declaration, page, part }) => {
			const source = `import { Hydrate, useState } from 'octane';
import { load } from 'octane/hydration';
function Counter() @{
  const [count, setCount] = useState(0);
  <button onClick={(event) => { event.stopPropagation(); setCount(count + 1); }}>{count as string}</button>
}
${declaration}
export function App() @{
  <main>${page}<Hydrate independent when={load()}>${part}</Hydrate></main>
}`;
			// The page module has to build, but nothing loads it.
			compile(source, '/project/src/Page.tsrx', { mode: 'client', dev });
			const { App } = evaluatePage(source, '', 'server', dev);
			const widget = evaluatePage(source, '?octane-hydrate=0', 'client', dev);
			const host = document.createElement('div');
			host.innerHTML = renderToString(App, undefined, {
				independentHydration: {
					buildId: 'typescript-build',
					resolve: (moduleId) => ({ moduleId, styles: [] }),
				},
			}).html;
			document.body.append(host);
			const errors: unknown[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'typescript-build',
				loadStyles() {},
				loadModule: async () => widget,
				onError: (error) => errors.push(error),
			});
			try {
				const button = host.querySelector('button')!;
				await vi.waitFor(() => {
					button.click();
					expect(button.textContent).toBe('1');
				});
				expect(host.querySelector('button')).toBe(button);
				expect(errors).toEqual([]);
			} finally {
				cleanup();
				host.remove();
			}
		},
	);

	it.each([true, false])(
		'loads a page with a widget when its enum reads an import (dev: %s)',
		(dev) => {
			const source = `import { Hydrate, memo } from 'octane';
import { load } from 'octane/hydration';
enum Size { Last = [memo].length }
export function App() @{
  <main><p>{Size.Last as string}</p><Hydrate independent when={load()}><i>widget</i></Hydrate></main>
}`;
			const { App: ServerApp } = evaluatePage(source, '', 'server', dev);
			const { App } = evaluatePage(source, '', 'client', dev);
			const host = document.createElement('div');
			host.innerHTML = renderToString(ServerApp, undefined, {
				independentHydration: {
					buildId: 'typescript-build',
					resolve: (moduleId) => ({ moduleId, styles: [] }),
				},
			}).html;
			const paragraph = host.querySelector('p')!;
			const errors: unknown[] = [];
			const root = hydrateRoot(host, App, undefined, {
				onRecoverableError: (error) => errors.push(error),
			});
			flushSync(() => {});
			expect(host.querySelector('p')).toBe(paragraph);
			expect(paragraph.textContent).toBe('1');
			expect(errors).toEqual([]);
			root.unmount();
		},
	);

	it.each(
		[false, true].flatMap((dev) =>
			['<div><Panel /></div>', '<Panel />'].map((content) => ({ dev, content })),
		),
	)(
		'keeps the server HTML of a widget whose own component renders only another component (%j)',
		async ({ dev, content }) => {
			const source = `import { Hydrate, useState } from 'octane';
import { interaction } from 'octane/hydration';
function Counter() @{
  const [count, setCount] = useState(0);
  <button type="button" onClick={() => setCount(count + 1)}>{'Count ' + count}</button>
}
function Panel() @{ <Counter /> }
export function App() @{
  <Hydrate independent when={interaction({ events: 'click' })}>${content}</Hydrate>
}`;
			const file = '/project/src/Panel.tsrx';
			const evaluate = (query: string, mode: 'client' | 'server') =>
				evaluateCompiledFixtureCode(
					compile(source, file + query, { mode, dev }).code,
					file,
					mode,
					undefined,
				);
			const widget = evaluate('?octane-hydrate=0', 'client');
			const host = document.createElement('div');
			host.innerHTML = renderToString(evaluate('', 'server')['App'], undefined, {
				independentHydration: {
					buildId: 'component-output-test',
					resolve: (moduleId) => ({ moduleId, styles: [] }),
				},
			}).html;
			document.body.append(host);
			const button = host.querySelector('button')!;
			const errors: unknown[] = [];
			const cleanup = bootstrapIndependentHydration(host, {
				buildId: 'component-output-test',
				loadStyles() {},
				loadModule: async () => widget,
				onError: (error) => errors.push(error),
			});
			try {
				button.click();
				await vi.waitFor(() => expect(host.textContent).toContain('Count 1'));
				expect(host.querySelector('button')).toBe(button);
				expect(errors).toEqual([]);
			} finally {
				cleanup();
				host.remove();
			}
		},
	);

	it('escapes inert sidecar delimiters without losing capture data', () => {
		const manifest = createIndependentHydrateManifest(
			template('widget'),
			['</script><!--&'],
			'instance',
			'build',
			{ moduleId: 'widget.js', styles: [] },
		);
		const serialized = serializeIndependentHydrateManifest(manifest);
		expect(serialized).not.toContain('</script>');
		expect(serialized).not.toContain('<!--');
		expect(JSON.parse(serialized)).toEqual(manifest);
	});
});
