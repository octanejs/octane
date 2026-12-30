import { describe, expect, it, vi } from 'vitest';
import {
	act,
	Activity,
	createContext as createDomContext,
	createElement,
	createRoot,
	flushSync,
	memo,
	startTransition as startDomTransition,
	useContext as useDomContext,
	type ComponentBody,
} from '../src/index.js';
import { createContext as createNativeContext } from '../src/universal-native.js';
import * as UniversalRuntime from '../src/universal.js';
import {
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	flushUniversalSync,
	isRendererRegion,
	rendererRegion,
	startTransition,
	universalComponent,
	universalContext,
	universalPlan,
	universalTry,
	universalValue,
	use,
	useContext,
	useLayoutEffect,
	useMemo,
	useSyncExternalStore,
	useState,
	useTransition,
	type RendererRegion,
	type UniversalComponent,
} from '../src/universal.js';
import { installTestClock } from '../src/testing.js';
import { mount } from './_helpers.js';
import {
	AbandonedBoundaryApp,
	InlineAlternatingBoundaryApp,
	MixedBoundaryApp,
} from './_fixtures/universal-mixed-boundaries.tsrx';
import { ReverseScene } from './_fixtures/universal-mixed-scene.object.tsrx';
import { StyledReverseScene } from './_fixtures/universal-styled-region.object.tsrx';
import { ReverseOwnerDom } from './_fixtures/universal-reverse-owner.tsrx';
import { OwnedCanvasApp } from './_fixtures/universal-owned-canvas-app.tsrx';
import { getOwnedCanvasContainer } from './_fixtures/universal-owned-canvas.tsrx';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import {
	PreparedThenSiblingBoundaryApp,
	ProjectedBoundaryApp,
	SequentialProjectedBoundaryApp,
} from './_fixtures/universal-projected-boundary.tsrx';
import { Canvas } from './_fixtures/universal-renderer-boundaries.tsrx';
import {
	UniversalActivityBoundaryFixture,
	UniversalActivityPageFixture,
	UniversalBoundaryFixture,
	UniversalPendingBoundaryFixture,
	UniversalScenesFixture,
	UniversalSchedulerBridgeApp,
	UniversalSuspendingSiblingFixture,
	UniversalTheme,
	UniversalThrowingSiblingFixture,
} from './_fixtures/universal-boundary.tsrx';

function objectRoot() {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver());
	return { container, root };
}

function compiledPendingBoundary(dev: boolean, id: string) {
	return loadCompiledFixtureSource(
		`import { use } from 'octane';
export function Scene(props: { wait: Promise<string>; gate?: Promise<void>; title?: string }) @{
	if (props.gate) use(props.gate);
	@try { const value = use(props.wait); <label value={value} title={props.title} /> }
	@pending { <label value="pending" title={props.title} /> }
}`,
		{
			id,
			mode: 'client',
			compileOptions: {
				dev,
				hmr: false,
				renderer: {
					id: 'object',
					module: 'octane/universal',
					target: 'universal',
					text: 'host',
				},
			},
			runtimeModules: { 'octane/universal': UniversalRuntime },
		},
	);
}

// A retry resubscribed to an already-observed settlement waits one macrotask.
async function settleRetries(): Promise<void> {
	for (let turn = 0; turn < 2; turn++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		for (let index = 0; index < 20; index++) await Promise.resolve();
	}
}

function controlledObjectRoot() {
	const container = createObjectContainer();
	const scheduled: Array<() => void> = [];
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleMicrotask(callback) {
			scheduled.push(callback);
		},
	});
	return { container, root, scheduled };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

function fulfilled<T>(value: T): Promise<T> {
	return Object.assign(Promise.resolve(value), { status: 'fulfilled' as const, value });
}

interface ReverseOwnerProps {
	theme: unknown;
	log: (entry: string) => void;
	version?: number;
	error?: boolean;
	thenable?: PromiseLike<unknown>;
	throwCleanup?: boolean;
	hostRef?: (value: unknown) => void;
	capture?: (region: RendererRegion) => void;
	captureUpdate?: (update: (value: number) => void) => void;
}

const reverseRegionPlan = universalPlan('object', {
	kind: 'host',
	type: 'html-region',
	bindings: [['region', 0]],
});
const reverseStatusPlan = universalPlan('object', {
	kind: 'host',
	type: 'status',
	bindings: [['value', 0]],
});
const ReverseOwnerScene = defineUniversalComponent('object', (props: ReverseOwnerProps) =>
	universalContext(UniversalTheme, props.theme as string, () =>
		universalTry(
			() => {
				const [count, setCount] = useState(0, 'reverse-owner-count');
				props.captureUpdate?.(setCount);
				const region = rendererRegion('object', 'dom', ReverseOwnerDom, {
					log: props.log,
					version: props.version ?? 0,
					error: props.error,
					thenable: props.thenable,
					throwCleanup: props.throwCleanup,
					hostRef: props.hostRef,
					count,
				});
				props.capture?.(region);
				return universalValue(reverseRegionPlan, [region]);
			},
			() => universalValue(reverseStatusPlan, ['pending']),
			(error) => universalValue(reverseStatusPlan, [`caught:${(error as Error).message}`]),
		),
	),
);

interface ReverseProviderTopologyProps extends ReverseOwnerProps {
	provided: boolean;
}

const ReverseProviderTopologyScene = defineUniversalComponent(
	'object',
	(props: ReverseProviderTopologyProps) => {
		const renderRegion = () => {
			const region = rendererRegion('object', 'dom', ReverseOwnerDom, {
				log: props.log,
				version: props.version ?? 0,
			});
			props.capture?.(region);
			return universalValue(reverseRegionPlan, [region]);
		};
		return props.provided
			? universalContext(UniversalTheme, props.theme as string, renderRegion)
			: renderRegion();
	},
);

function committedDomRegion(
	container: ReturnType<typeof createObjectContainer>,
): RendererRegion<any> {
	const region = container.children[0]?.props.region;
	if (!isRendererRegion(region)) throw new Error('expected a committed DOM renderer region');
	return region;
}

async function flushBridgeWork(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

function hostTask(): Promise<void> {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			resolve();
		};
		channel.port2.postMessage(null);
	});
}

/** Drains bridge microtasks and the host tasks transition renders wait for. */
async function settle(): Promise<void> {
	for (let round = 0; round < 3; round++) {
		await flushBridgeWork();
		await hostTask();
	}
	await flushBridgeWork();
}

describe('compiler-owned renderer child regions', () => {
	it.each([
		['renderer-local', createNativeContext],
		['DOM', createDomContext],
	] as const)(
		'provides %s contexts through generic universal tags and preserves keyed children',
		(_name, createContext) => {
			const Theme = createContext('default');
			const { container, root } = objectRoot();
			const effects: string[] = [];
			const updates = new Map<string, (value: number) => void>();
			const plan = universalPlan('object', {
				kind: 'host',
				type: 'context-value',
				bindings: [
					['theme', 0],
					['count', 1],
				],
			});
			const Reader = defineUniversalComponent('object', (props: { id: string }) => {
				const [count, update] = useState(0, 'generic-context-reader-count');
				updates.set(props.id, update);
				useLayoutEffect(
					() => {
						effects.push(`mount:${props.id}`);
						return () => {
							effects.push(`cleanup:${props.id}`);
						};
					},
					[props.id],
					'generic-context-reader-effect',
				);
				return universalValue(plan, [useContext(Theme), count]);
			});
			const Scene = defineUniversalComponent(
				'object',
				(props: { entries: Array<{ id: string; theme: string }> }) =>
					props.entries.map(({ id, theme }) =>
						universalComponent(
							'object',
							Theme as unknown as UniversalComponent,
							{
								value: theme,
								children: () => universalComponent('object', Reader, { id }),
							},
							id,
						),
					),
			);

			try {
				root.render(Scene, {
					entries: [
						{ id: 'first', theme: 'dark' },
						{ id: 'second', theme: 'light' },
					],
				});
				const [first, second] = container.children;
				expect(first.props).toEqual({ theme: 'dark', count: 0 });
				expect(second.props).toEqual({ theme: 'light', count: 0 });
				expect(effects).toEqual(['mount:first', 'mount:second']);

				flushUniversalSync(() => updates.get('first')!(1));
				expect(first.props.count).toBe(1);
				root.render(Scene, {
					entries: [
						{ id: 'second', theme: 'blue' },
						{ id: 'first', theme: 'purple' },
					],
				});
				expect(container.children).toHaveLength(2);
				expect(container.children[0]).toBe(second);
				expect(container.children[1]).toBe(first);
				expect(first.props).toEqual({ theme: 'purple', count: 1 });
				expect(second.props).toEqual({ theme: 'blue', count: 0 });
				expect(effects).toEqual(['mount:first', 'mount:second']);

				root.render(Scene, { entries: [{ id: 'first', theme: 'green' }] });
				expect(container.children).toHaveLength(1);
				expect(container.children[0]).toBe(first);
				expect(first.props).toEqual({ theme: 'green', count: 1 });
				expect(effects).toEqual(['mount:first', 'mount:second', 'cleanup:second']);
			} finally {
				root.unmount();
			}
			expect(container.children).toEqual([]);
			expect(effects).toEqual(['mount:first', 'mount:second', 'cleanup:second', 'cleanup:first']);
		},
	);

	it.each([
		['renderer-local', createNativeContext],
		['DOM', createDomContext],
	] as const)(
		'remounts a single %s context provider when its descriptor key changes',
		(_name, createContext) => {
			const Theme = createContext('default');
			const { container, root } = objectRoot();
			const effects: string[] = [];
			let update!: (value: number) => void;
			const plan = universalPlan('object', {
				kind: 'host',
				type: 'single-context-value',
				bindings: [
					['theme', 0],
					['count', 1],
				],
			});
			const Reader = defineUniversalComponent('object', () => {
				const [count, setCount] = useState(0, 'single-context-reader-count');
				update = setCount;
				useLayoutEffect(
					() => {
						effects.push('mount');
						return () => {
							effects.push('cleanup');
						};
					},
					[],
					'single-context-reader-effect',
				);
				return universalValue(plan, [useContext(Theme), count]);
			});
			const Scene = defineUniversalComponent(
				'object',
				(props: { providerKey: string; theme: string }) =>
					universalComponent('object', Theme as unknown as UniversalComponent, {
						key: props.providerKey,
						value: props.theme,
						children: () => universalComponent('object', Reader),
					}),
			);

			try {
				root.render(Scene, { providerKey: 'initial', theme: 'dark' });
				const first = container.children[0];
				expect(first.props).toEqual({ theme: 'dark', count: 0 });
				flushUniversalSync(() => update(1));
				root.render(Scene, { providerKey: 'initial', theme: 'light' });
				expect(container.children[0]).toBe(first);
				expect(first.props).toEqual({ theme: 'light', count: 1 });
				expect(effects).toEqual(['mount']);

				root.render(Scene, { providerKey: 'replacement', theme: 'blue' });
				expect(container.children[0]).not.toBe(first);
				expect(container.children[0].props).toEqual({ theme: 'blue', count: 0 });
				expect(effects).toEqual(['mount', 'cleanup', 'mount']);
			} finally {
				root.unmount();
			}
			expect(container.children).toEqual([]);
			expect(effects).toEqual(['mount', 'cleanup', 'mount', 'cleanup']);
		},
	);

	it('renders renderer-local context providers through DOM owners without replacing their children', () => {
		const Theme = createNativeContext('default');
		const Reader = () =>
			createElement('span', { className: 'renderer-local-theme' }, useDomContext(Theme as any));
		const Provider = ({ theme }: { theme: string }) =>
			createElement(Theme as any, { value: theme }, createElement(Reader, null));
		const mounted = mount(Provider as unknown as ComponentBody<{ theme: string }>, {
			theme: 'dark',
		});

		try {
			const label = mounted.find('.renderer-local-theme');
			expect(label.textContent).toBe('dark');
			mounted.update(Provider as unknown as ComponentBody<{ theme: string }>, {
				theme: 'light',
			});
			expect(mounted.find('.renderer-local-theme')).toBe(label);
			expect(label.textContent).toBe('light');
		} finally {
			mounted.unmount();
		}
	});

	it('settles DOM-owned universal work using the active host scheduler automatically', () => {
		const bridged = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'bridged',
			bindings: [['version', 0]],
		});
		let setDomVersion!: (value: number) => void;
		const BridgedScene = defineUniversalComponent('object', (props: { version: number }) =>
			universalValue(plan, [props.version]),
		);
		const mounted = mount(UniversalSchedulerBridgeApp, {
			root: bridged.root,
			component: BridgedScene,
			captureUpdate(update: (value: number) => void) {
				setDomVersion = update;
			},
			onUniversalLayout() {},
		});

		try {
			const hostRuntime = UniversalRuntime as typeof UniversalRuntime & {
				getUniversalHostFlusher?: () => typeof flushSync | undefined;
			};
			const result = flushUniversalSync(() => {
				setDomVersion(1);
				return 'settled';
			}, hostRuntime.getUniversalHostFlusher?.());
			expect(result).toBe('settled');
			expect(bridged.container.children[0].props.version).toBe(1);
		} finally {
			mounted.unmount();
		}
	});

	it('settles direct and DOM-owned universal cascades in one host scheduler boundary', () => {
		const direct = objectRoot();
		const bridged = objectRoot();
		const directPlan = universalPlan('object', {
			kind: 'host',
			type: 'direct',
			bindings: [['value', 0]],
		});
		const bridgedPlan = universalPlan('object', {
			kind: 'host',
			type: 'bridged',
			bindings: [['version', 0]],
		});
		let setDirect!: (value: number) => void;
		let setDomVersion!: (value: number) => void;
		const DirectScene = defineUniversalComponent('object', () => {
			const [value, updateValue] = useState(0, 'direct-state');
			setDirect = updateValue;
			useLayoutEffect(
				() => {
					if (value === 1) setDomVersion(1);
				},
				[value],
				'direct-layout',
			);
			return universalValue(directPlan, [value]);
		});
		const BridgedScene = defineUniversalComponent<{
			version: number;
			onLayout: (version: number) => void;
		}>('object', (props) => {
			useLayoutEffect(
				() => props.onLayout(props.version),
				[props.onLayout, props.version],
				'bridged-layout',
			);
			return universalValue(bridgedPlan, [props.version]);
		});

		direct.root.render(DirectScene, undefined);
		const mounted = mount(UniversalSchedulerBridgeApp, {
			root: bridged.root,
			component: BridgedScene,
			captureUpdate(update: (value: number) => void) {
				setDomVersion = update;
			},
			onUniversalLayout(version: number) {
				if (version === 1) setDirect(2);
			},
		});

		const result = flushUniversalSync(() => {
			setDirect(1);
			return 'settled';
		}, flushSync);

		expect(result).toBe('settled');
		expect(direct.container.children[0].props.value).toBe(2);
		expect(bridged.container.children[0].props.version).toBe(1);

		mounted.unmount();
		direct.root.unmount();
	});

	it('keeps coalesced DOM prop updates urgent while bridged transition work suspends', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		const bridgedPlan = universalPlan('object', {
			kind: 'host',
			type: 'bridged',
			bindings: [
				['version', 0],
				['value', 1],
			],
		});
		let setDomVersion!: (value: number) => void;
		let begin!: () => void;
		const BridgedScene = defineUniversalComponent<{
			version: number;
			onLayout: (version: number) => void;
		}>('object', (props) => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			begin = () => startTransition(() => setResource(second.promise));
			return universalValue(bridgedPlan, [props.version, use(resource)]);
		});
		const bridged = controlledObjectRoot();
		const mounted = mount(UniversalSchedulerBridgeApp, {
			root: bridged.root,
			component: BridgedScene,
			captureUpdate(update: (value: number) => void) {
				setDomVersion = update;
			},
			onUniversalLayout() {},
		});
		while (bridged.scheduled.length > 0) bridged.scheduled.shift()!();

		begin();
		expect(bridged.scheduled).toHaveLength(1);
		flushSync(() => {
			bridged.scheduled.shift()!();
			setDomVersion(1);
		});
		expect(bridged.container.children[0].props).toMatchObject({ version: 1, value: 'first' });

		second.resolve('second');
		await flushBridgeWork();
		flushSync(() => {});
		expect(bridged.container.children[0].props).toMatchObject({ version: 1, value: 'second' });
		mounted.unmount();
	});

	it('keeps coalesced DOM context updates urgent while bridged transition work suspends', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		const childProps = {};
		const bridgedPlan = universalPlan('object', {
			kind: 'host',
			type: 'bridged',
			bindings: [
				['theme', 0],
				['value', 1],
			],
		});
		let begin!: () => void;
		const BridgedScene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			begin = () => startTransition(() => setResource(second.promise));
			return universalValue(bridgedPlan, [useContext(UniversalTheme), use(resource)]);
		});
		const bridged = controlledObjectRoot();
		const initialProps = {
			root: bridged.root,
			component: BridgedScene,
			childProps,
			theme: 'light',
			log() {},
			failAfterPrepare: false,
		};
		const mounted = mount(UniversalBoundaryFixture, initialProps);
		while (bridged.scheduled.length > 0) bridged.scheduled.shift()!();

		begin();
		expect(bridged.scheduled).toHaveLength(1);
		flushSync(() => {
			bridged.scheduled.shift()!();
			mounted.root.render(UniversalBoundaryFixture, { ...initialProps, theme: 'dark' });
		});
		expect(bridged.container.children[0].props).toMatchObject({ theme: 'dark', value: 'first' });

		second.resolve('second');
		await flushBridgeWork();
		flushSync(() => {});
		expect(bridged.container.children[0].props).toMatchObject({ theme: 'dark', value: 'second' });
		mounted.unmount();
	});

	it('keeps an urgent DOM pending projection visible across bridged transition invalidation', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'bridged',
			bindings: [
				['value', 0],
				['count', 1],
			],
		});
		let begin!: () => void;
		const BridgedScene = defineUniversalComponent<{
			resource: Promise<string>;
		}>('object', (props) => {
			const [count, setCount] = useState(0, 'count');
			begin = () => startTransition(() => setCount(1));
			return universalValue(plan, [use(props.resource), count]);
		});
		const bridged = controlledObjectRoot();
		const mounted = mount(UniversalPendingBoundaryFixture, {
			root: bridged.root,
			component: BridgedScene,
			childProps: { resource: first },
		});
		while (bridged.scheduled.length > 0) bridged.scheduled.shift()!();

		mounted.update(UniversalPendingBoundaryFixture, {
			root: bridged.root,
			component: BridgedScene,
			childProps: { resource: second.promise },
		});
		expect(mounted.find('.projected-pending').textContent).toBe('pending');

		begin();
		expect(bridged.scheduled.length).toBeGreaterThanOrEqual(2);
		bridged.scheduled.shift()!(); // Abandon the root attempt after the DOM fallback owns retry.
		flushSync(() => bridged.scheduled.shift()!()); // Promotion must preserve that projection.
		expect(mounted.find('.projected-pending').textContent).toBe('pending');
		expect(bridged.container.children[0].props).toMatchObject({ value: 'first', count: 0 });

		await act(async () => {
			second.resolve('second');
			await flushBridgeWork();
		});
		expect(mounted.container.querySelector('.projected-pending')).toBeNull();
		expect(bridged.container.children[0].props).toMatchObject({ value: 'second', count: 1 });

		mounted.unmount();
		expect(bridged.container.children).toEqual([]);
		const Probe = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			return universalValue(plan, ['probe', pending]);
		});
		const probe = objectRoot();
		probe.root.render(Probe, undefined);
		expect(probe.container.children[0].props.count).toBe(false);
		probe.root.unmount();
	});

	it('projects an initial host suspension and clears its abandoned owner bridge', async () => {
		const { container, root } = objectRoot();
		const never = new Promise<string>(() => {});
		const suspended = mount(ProjectedBoundaryApp, { root, resource: never });
		expect(suspended.find('.projected-pending').textContent).toBe('pending');
		expect(container.children).toEqual([]);

		await flushBridgeWork();
		suspended.unmount();

		const ready = {
			status: 'fulfilled' as const,
			value: 'ready after abandon',
			then() {},
		};
		const remounted = mount(ProjectedBoundaryApp, { root, resource: ready });
		expect(remounted.container.querySelector('.projected-pending')).toBeNull();
		expect(container.children).toHaveLength(1);
		expect(container.children[0].props.value).toBe('ready after abandon');

		remounted.unmount();
		expect(container.children).toEqual([]);
	});

	it('retains a committed host root and accepts newer props while an older suspension is pending', async () => {
		const { container, root } = objectRoot();
		const ready = {
			status: 'fulfilled' as const,
			value: 'first',
			then() {},
		};
		const mounted = mount(ProjectedBoundaryApp, { root, resource: ready });
		const scene = container.children[0];
		expect(scene.props.value).toBe('first');

		const obsolete = new Promise<string>(() => {});
		mounted.update(ProjectedBoundaryApp, { root, resource: obsolete });
		expect(mounted.find('.projected-pending').textContent).toBe('pending');
		expect(container.children).toEqual([scene]);

		const latest = {
			status: 'fulfilled' as const,
			value: 'latest',
			then() {},
		};
		mounted.update(ProjectedBoundaryApp, { root, resource: latest });
		await flushBridgeWork();
		expect(mounted.container.querySelector('.projected-pending')).toBeNull();
		expect(container.children).toEqual([scene]);
		expect(scene.props.value).toBe('latest');

		mounted.unmount();
		expect(container.children).toEqual([]);
	});

	it.each([
		['development control', true, 'none'],
		['production control', false, 'none'],
		['development abort before settlement', true, 'before'],
		['production abort before settlement', false, 'before'],
		['development abort after settlement', true, 'after'],
		['production abort after settlement', false, 'after'],
	] as const)(
		'keeps a committed pending boundary retry after a later attempt is aborted (%s)',
		async (_case, dev, abortTiming) => {
			const { container, root } = objectRoot();
			let resolveWait!: (value: string) => void;
			const wait = new Promise<string>((resolve) => {
				resolveWait = resolve;
			});
			const { Scene } = compiledPendingBoundary(dev, '/src/universal-aborted-pending-replay.tsrx');

			try {
				root.render(Scene, { wait });
				expect(container.children.map((child) => child.props.value)).toEqual(['pending']);

				const prepared = abortTiming === 'none' ? null : root.prepare(Scene, { wait });
				if (abortTiming === 'before') prepared!.abort();

				resolveWait('ready');
				await wait;
				for (let index = 0; index < 20; index++) await Promise.resolve();
				if (abortTiming === 'after') prepared!.abort();
				await settleRetries();
				expect(container.children.map((child) => child.props.value)).toEqual(['ready']);
			} finally {
				root.unmount();
			}
		},
	);

	it('restores a committed pending boundary retry when replacement host preparation throws', async () => {
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		let rejectPreparation = false;
		const driver: ReturnType<typeof createObjectDriver> = {
			...baseDriver,
			prepareBatch(target, batch, context) {
				if (rejectPreparation) throw new Error('replacement host preparation failed');
				return baseDriver.prepareBatch(target, batch, context);
			},
		};
		const root = createUniversalRoot(container, driver);
		let resolveWait!: (value: string) => void;
		const wait = new Promise<string>((resolve) => {
			resolveWait = resolve;
		});
		const { Scene } = compiledPendingBoundary(false, '/src/universal-rejected-pending-replay.tsrx');

		try {
			root.render(Scene, { wait });
			rejectPreparation = true;
			expect(() => root.prepare(Scene, { wait })).toThrow('replacement host preparation failed');
			rejectPreparation = false;
			resolveWait('ready');
			await wait;
			for (let index = 0; index < 20; index++) await Promise.resolve();
			expect(container.children.map((child) => child.props.value)).toEqual(['ready']);
		} finally {
			root.unmount();
		}
	});

	it('keeps a committed pending boundary retry with an attempt that outlives a rejected successor', async () => {
		const { container, root } = objectRoot();
		let resolveWait!: (value: string) => void;
		const wait = new Promise<string>((resolve) => {
			resolveWait = resolve;
		});
		const { Scene } = compiledPendingBoundary(
			false,
			'/src/universal-surviving-pending-replay.tsrx',
		);
		const plan = universalPlan('other', { kind: 'host', type: 'node' });
		const Wrong = defineUniversalComponent('other', () => universalValue(plan));

		try {
			root.render(Scene, { wait });
			const prepared = root.prepare(Scene, { wait });
			expect(() => root.prepare(Wrong, undefined)).toThrow(/cannot render component "other"/);
			expect(prepared.status).toBe('prepared');
			prepared.abort();
			resolveWait('ready');
			await wait;
			for (let index = 0; index < 20; index++) await Promise.resolve();
			expect(container.children.map((child) => child.props.value)).toEqual(['ready']);
		} finally {
			root.unmount();
		}
	});

	it.each([
		['abort', false, 'abort'],
		['abort while superseding', true, 'abort'],
		['commit', false, 'commit'],
	] as const)(
		'keeps a committed pending boundary retry across a different component attempt (%s)',
		async (_case, superseding, outcome) => {
			const { container, root } = objectRoot();
			let resolveWait!: (value: string) => void;
			const wait = new Promise<string>((resolve) => {
				resolveWait = resolve;
			});
			const { Scene } = compiledPendingBoundary(
				false,
				'/src/universal-replaced-pending-replay.tsrx',
			);
			const plan = universalPlan('object', { kind: 'host', type: 'other' });
			const Other = defineUniversalComponent('object', () => universalValue(plan));

			try {
				root.render(Scene, { wait });
				if (superseding) root.prepare(Scene, { wait });
				const replacement = root.prepare(Other, undefined);
				expect(replacement.status).toBe('prepared');
				if (outcome === 'commit') replacement.commit();
				else replacement.abort();
				resolveWait('ready');
				await wait;
				await settleRetries();
				expect(container.children.map((child) => child.props.value ?? child.type)).toEqual(
					outcome === 'commit' ? ['other'] : ['ready'],
				);
			} finally {
				root.unmount();
			}
		},
	);

	it.each([
		['development commit', true, 'commit'],
		['production commit', false, 'commit'],
		['development abort', true, 'abort'],
		['production abort', false, 'abort'],
	] as const)(
		'hands a committed pending boundary retry to a successor attempt (%s)',
		async (_case, dev, outcome) => {
			const { container, root } = objectRoot();
			let resolveWait!: (value: string) => void;
			const wait = new Promise<string>((resolve) => {
				resolveWait = resolve;
			});
			const { Scene } = compiledPendingBoundary(
				dev,
				'/src/universal-superseded-pending-replay.tsrx',
			);

			try {
				root.render(Scene, { wait });
				root.prepare(Scene, { wait });
				const successor = root.prepare(Scene, { wait });

				resolveWait('ready');
				await wait;
				for (let index = 0; index < 20; index++) await Promise.resolve();
				// The settled retry must not discard the host-held successor.
				expect(successor.status).toBe('prepared');
				expect(container.children.map((child) => child.props.value)).toEqual(['pending']);

				if (outcome === 'commit') successor.commit();
				else successor.abort();
				await settleRetries();
				expect(container.children.map((child) => child.props.value)).toEqual(['ready']);
			} finally {
				root.unmount();
			}
		},
	);

	it.each([
		['development abort', true, 'abort'],
		['production abort', false, 'abort'],
		['development abort after retry', true, 'abort after retry'],
		['production abort after retry', false, 'abort after retry'],
	] as const)(
		'restores a committed pending boundary retry only while a suspended attempt is live (%s)',
		async (_case, dev, outcome) => {
			const { container, root } = objectRoot();
			let resolveWait!: (value: string) => void;
			const wait = new Promise<string>((resolve) => {
				resolveWait = resolve;
			});
			let resolveGate!: () => void;
			const gate = new Promise<void>((resolve) => {
				resolveGate = resolve;
			});
			const { Scene } = compiledPendingBoundary(
				dev,
				'/src/universal-suspended-pending-replay.tsrx',
			);
			const labels = () =>
				container.children.map((child) => `${child.props.title}:${child.props.value}`);

			try {
				root.render(Scene, { wait, title: 'first' });
				const attempt = root.prepare(Scene, { wait, gate, title: 'second' });
				expect(attempt.status).toBe('suspended');

				if (outcome === 'abort') {
					attempt.abort();
					resolveWait('ready');
					await wait;
					for (let index = 0; index < 20; index++) await Promise.resolve();
					expect(labels()).toEqual(['first:ready']);
					return;
				}

				resolveGate();
				await gate;
				for (let index = 0; index < 20; index++) await Promise.resolve();
				resolveWait('ready');
				await wait;
				for (let index = 0; index < 20; index++) await Promise.resolve();
				expect(labels()).toEqual(['second:ready']);
				// Its retry already committed, so a late abort must not replay the older input.
				attempt.abort();
				await settleRetries();
				expect(labels()).toEqual(['second:ready']);
			} finally {
				root.unmount();
			}
		},
	);

	it.each(['commit', 'unmount'] as const)(
		'keeps a projected retry private until its delayed %s',
		async (outcome) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
			const { container, root } = objectRoot();
			const resource = deferred<string>();
			let mounted: ReturnType<typeof mount> | undefined;
			try {
				mounted = mount(ProjectedBoundaryApp, { root, resource: resource.promise });
				await vi.advanceTimersByTimeAsync(20);
				resource.resolve('staged scene');
				await resource.promise;
				await flushBridgeWork();
				expect(mounted.find('.projected-pending').textContent).toBe('pending');
				expect(container.children).toEqual([]);

				if (outcome === 'unmount') {
					mounted.unmount();
					mounted = undefined;
					await vi.advanceTimersByTimeAsync(200);
					expect(container.children).toEqual([]);
					// A discarded first attempt must release its bridge without
					// consuming the still-uncommitted universal root's lifetime.
					mounted = mount(ProjectedBoundaryApp, { root, resource: fulfilled('new owner') });
					expect(container.children).toHaveLength(1);
					expect(container.children[0].props.value).toBe('new owner');
				} else {
					await vi.advanceTimersByTimeAsync(79);
					expect(mounted.find('.projected-pending').textContent).toBe('pending');
					expect(container.children).toEqual([]);
					await vi.advanceTimersByTimeAsync(1);
					expect(mounted.container.querySelector('.projected-pending')).toBeNull();
					expect(container.children).toHaveLength(1);
					expect(container.children[0].props.value).toBe('staged scene');
				}
			} finally {
				mounted?.unmount();
				vi.useRealTimers();
			}
		},
	);

	it('keeps the DOM fallback visible across sequential projected suspensions', async () => {
		const { container, root } = objectRoot();
		let resolveFirst!: (value: string) => void;
		let resolveSecond!: (value: string) => void;
		const first = new Promise<string>((resolve) => {
			resolveFirst = resolve;
		});
		const second = new Promise<string>((resolve) => {
			resolveSecond = resolve;
		});
		const secondFor = vi.fn(() => second);
		const mounted = mount(SequentialProjectedBoundaryApp, { root, first, secondFor });

		expect(mounted.find('.projected-pending').textContent).toBe('pending');
		expect(container.children).toEqual([]);

		await act(async () => {
			resolveFirst('asset-key');
			await first;
			await flushBridgeWork();
		});
		expect(secondFor).toHaveBeenCalledWith('asset-key');
		expect(mounted.find('.projected-pending').textContent).toBe('pending');
		expect(container.children).toEqual([]);

		await act(async () => {
			resolveSecond('sequential asset ready');
			await second;
			await flushBridgeWork();
		});
		expect(mounted.container.querySelector('.projected-pending')).toBeNull();
		expect(container.children).toHaveLength(1);
		expect(container.children[0].props.value).toBe('sequential asset ready');

		mounted.unmount();
		expect(container.children).toEqual([]);
	});

	it('retains one boundary owner when a later DOM sibling suspends before layout', async () => {
		const { container, root } = objectRoot();
		let resolve!: (value: string) => void;
		const resource = new Promise<string>((done) => {
			resolve = done;
		});
		const mounted = mount(PreparedThenSiblingBoundaryApp, {
			root,
			resource,
			value: 'prepared before sibling',
		});

		expect(mounted.find('.projected-pending').textContent).toBe('pending');
		expect(container.children).toEqual([]);
		await flushBridgeWork();

		await act(async () => {
			resolve('sibling ready');
			await resource;
			await flushBridgeWork();
		});
		expect(mounted.container.querySelector('.projected-pending')).toBeNull();
		expect(mounted.find('.projected-sibling').textContent).toBe('sibling ready');
		expect(container.children).toHaveLength(1);
		expect(container.children[0].props.value).toBe('prepared before sibling');

		mounted.unmount();
		expect(container.children).toEqual([]);
	});

	it('rejects replacing a hidden boundary root after its insertion lifetime commits', async () => {
		const first = objectRoot();
		const second = objectRoot();
		const resource = new Promise<string>(() => {});
		const mounted = mount(PreparedThenSiblingBoundaryApp, {
			root: first.root,
			resource,
			value: 'first root',
		});

		expect(mounted.find('.projected-pending').textContent).toBe('pending');
		await flushBridgeWork();
		mounted.update(PreparedThenSiblingBoundaryApp, {
			root: second.root,
			resource,
			value: 'replacement root',
		});

		expect(mounted.find('.projected-error').textContent).toBe(
			'Changing the root owned by a mounted universal boundary is not supported.',
		);
		expect(first.container.children).toEqual([]);
		expect(second.container.children).toEqual([]);
		mounted.unmount();
	});

	it('executes the package-facing Canvas authoring form with an owned root', () => {
		const mounted = mount(OwnedCanvasApp);
		const canvas = mounted.find('.owned-object-canvas');
		const container = getOwnedCanvasContainer(canvas);

		expect(container.children.map((child) => child.type)).toEqual(['scene', 'mesh']);
		expect(container.commits).toHaveLength(1);

		mounted.unmount();
		expect(container.children).toEqual([]);
		expect(container.commits).toHaveLength(2);
	});

	it('executes Canvas children through a universal root while preserving DOM ownership', async () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		const refs: unknown[] = [];
		const hostRef = (value: unknown) => refs.push(value);
		const mounted = mount(MixedBoundaryApp, {
			root,
			theme: 'dark',
			log: (entry: string) => log.push(entry),
			hostRef,
		});

		expect(mounted.html()).toBe('<!--comp--><!--/comp-->');
		expect(container.children.map((child) => child.type)).toEqual(['scene', 'mesh']);
		const scene = container.children[0];
		expect(scene.props).toMatchObject({ theme: 'dark', count: 0 });
		expect(container.children[1].props).toEqual({ kind: 'inline' });
		expect(refs).toEqual([scene]);
		expect(log).toEqual(['scene-layout:dark:0']);
		expect(container.commits).toHaveLength(1);

		container.dispatchEvent(scene, 'select', { delta: 2 });
		await Promise.resolve();
		await Promise.resolve();
		expect(scene.props.count).toBe(2);
		expect(container.commits).toHaveLength(2);

		mounted.update(MixedBoundaryApp, {
			root,
			theme: 'light',
			log: (entry: string) => log.push(entry),
			hostRef,
		});
		expect(container.children[0]).toBe(scene);
		expect(scene.props).toMatchObject({ theme: 'light', count: 2 });
		expect(container.commits).toHaveLength(3);

		mounted.unmount();
		expect(container.children).toEqual([]);
		expect(refs.at(-1)).toBe(null);
		expect(log).toContain('scene-cleanup:light:2');
	});

	it('clears an abandoned boundary bridge when prepared host abort throws', () => {
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const root = createUniversalRoot(container, {
			...baseDriver,
			prepareBatch(target, batch, context) {
				const prepared = baseDriver.prepareBatch(target, batch, context);
				return {
					...prepared,
					abort() {
						prepared.abort();
						throw new Error('boundary prepared abort fault');
					},
				};
			},
		});
		const queued: Array<() => void> = [];
		const queue = vi
			.spyOn(globalThis, 'queueMicrotask')
			.mockImplementation((callback) => queued.push(callback));
		try {
			expect(() =>
				mount(AbandonedBoundaryApp, {
					root,
					log: () => {},
				}),
			).toThrow('DOM sibling failed after renderer boundary');

			let abortFault: unknown;
			for (const callback of [...queued]) {
				try {
					callback();
				} catch (error) {
					if ((error as Error).message === 'boundary prepared abort fault') abortFault = error;
					else throw error;
				}
			}
			expect(abortFault).toMatchObject({ message: 'boundary prepared abort fault' });
			expect(container.children).toEqual([]);
			expect(container.instanceCount).toBe(0);
		} finally {
			queue.mockRestore();
		}

		const remounted = mount(MixedBoundaryApp, {
			root,
			theme: 'remounted',
			log: () => {},
		});
		expect(container.children.map((child) => child.type)).toEqual(['scene', 'mesh']);
		remounted.unmount();
	});

	it('materializes the shared reverse Html region as an executable DOM component', () => {
		const { container, root } = objectRoot();
		root.render(ReverseScene, { label: 'overlay' });
		const boundary = container.children[0];
		expect(boundary.type).toBe('html-region');
		const region = boundary.props.region;
		expect(isRendererRegion(region)).toBe(true);
		const typed = region as RendererRegion<{ render: () => unknown }>;
		expect(typed).toMatchObject({ ownerRenderer: 'object', childRenderer: 'dom' });

		const dom = mount(typed.component as ComponentBody<{ render: () => unknown }>, typed.props);
		expect(dom.html()).toBe('<!----><section class="overlay">overlay</section><!---->');

		dom.unmount();
		root.unmount();
	});

	it('embeds a scoped stylesheet in a reverse Html region without rewriting it', () => {
		const { container, root } = objectRoot();
		root.render(StyledReverseScene, { label: 'styled' });
		const region = container.children[0].props.region as RendererRegion<{
			render: () => unknown;
		}>;
		const dom = mount(region.component as ComponentBody<{ render: () => unknown }>, region.props);
		const section = dom.find('section');
		expect(section.textContent).toBe('styled');
		const scope = [...section.classList].find((name) => name !== 'overlay');
		expect(scope).toBeTruthy();
		const css = [...document.querySelectorAll('style')].map((style) => style.textContent).join('');
		expect(css).toContain(`.overlay.${scope}`);
		dom.unmount();
		root.unmount();
	});

	it('lowers nested Canvas and Html regions under each alternating renderer owner', () => {
		const outer = objectRoot();
		const nested = objectRoot();
		const mounted = mount(InlineAlternatingBoundaryApp, {
			root: outer.root,
			nestedRoot: nested.root,
			label: 'overlay',
		});

		expect(outer.container.children.map((child) => child.type)).toEqual(['html-region']);
		const region = outer.container.children[0].props.region;
		expect(isRendererRegion(region)).toBe(true);
		const typed = region as RendererRegion<{ render: () => unknown }>;
		const dom = mount(typed.component as ComponentBody<{ render: () => unknown }>, typed.props);

		expect(dom.find('.overlay').textContent).toBe('overlay');
		expect(nested.container.children).toHaveLength(1);
		expect(nested.container.children[0]).toMatchObject({
			type: 'nested-mesh',
			props: { depth: 'inner' },
		});

		dom.unmount();
		expect(nested.container.children).toEqual([]);
		mounted.unmount();
		expect(outer.container.children).toEqual([]);
	});

	it('rejects a renderer-region payload whose identity does not match its boundary', () => {
		const { root } = objectRoot();
		const badRegion = rendererRegion('dom', 'other', () => null, {});
		expect(() =>
			mount(Canvas as ComponentBody<any>, {
				root,
				children: badRegion,
			}),
		).toThrow('cannot mount region "dom" -> "other"');
		root.unmount();
	});
});

describe('reverse renderer owner bridge', () => {
	it('reads live universal context through a memoized DOM child', () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		root.render(ReverseOwnerScene, { theme: 'dark', log: (entry) => log.push(entry) });
		const first = committedDomRegion(container);
		const body = first.component as ComponentBody<any>;
		const dom = mount(body, first.props);
		const label = dom.find('.reverse-theme');
		expect(label.textContent).toBe('dark');

		root.render(ReverseOwnerScene, {
			theme: 'light',
			log: (entry) => log.push(entry),
			version: 1,
		});
		const next = committedDomRegion(container);
		dom.update(body, next.props);
		expect(dom.find('.reverse-theme')).toBe(label);
		expect(label.textContent).toBe('light');

		dom.unmount();
		root.unmount();
	});

	it('remounts a reverse DOM owner when Provider topology changes', () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		const record = (entry: string) => log.push(entry);
		let captured: RendererRegion<any> | null = null;
		const props = (provided: boolean, theme: string): ReverseProviderTopologyProps => ({
			provided,
			theme,
			log: record,
			capture: (region) => {
				captured = region;
			},
		});

		root.render(ReverseProviderTopologyScene, props(true, 'dark'));
		const first = captured!;
		const body = first.component as ComponentBody<any>;
		const firstDom = mount(body, first.props);
		expect(firstDom.find('.reverse-theme').textContent).toBe('dark');
		expect(log).toEqual(['dom-layout']);

		root.render(ReverseProviderTopologyScene, props(false, 'ignored'));
		expect(firstDom.html()).toBe('');
		expect(log).toEqual(['dom-layout', 'dom-cleanup']);
		const second = captured!;
		expect(second).not.toBe(first);
		const secondDom = mount(body, second.props);
		const defaultLabel = secondDom.find('.reverse-theme');
		expect(defaultLabel.textContent).toBe('default');

		root.render(ReverseProviderTopologyScene, props(false, 'still-ignored'));
		const retained = captured!;
		secondDom.update(body, retained.props);
		expect(secondDom.find('.reverse-theme')).toBe(defaultLabel);
		expect(log).toEqual(['dom-layout', 'dom-cleanup', 'dom-layout']);

		root.render(ReverseProviderTopologyScene, props(true, 'light'));
		expect(secondDom.html()).toBe('');
		expect(log).toEqual(['dom-layout', 'dom-cleanup', 'dom-layout', 'dom-cleanup']);
		const third = captured!;
		const thirdDom = mount(body, third.props);
		expect(thirdDom.find('.reverse-theme').textContent).toBe('light');
		root.unmount();
		expect(thirdDom.html()).toBe('');
		expect(log.at(-1)).toBe('dom-cleanup');
	});

	it('rejects attachment from an uncommitted universal descriptor', () => {
		const { container, root } = objectRoot();
		let captured: RendererRegion<any> | null = null;
		const attempt = root.prepare(ReverseOwnerScene, {
			theme: 'dark',
			log: () => {},
			capture: (region) => {
				captured = region;
			},
		});
		expect(attempt.status).toBe('prepared');
		expect(captured).not.toBeNull();

		const element = document.createElement('div');
		document.body.appendChild(element);
		const domRoot = createRoot(element);
		expect(() =>
			domRoot.render(captured!.component as ComponentBody<any>, captured!.props),
		).toThrow(/cannot attach before its universal region commits/);
		domRoot.unmount();
		element.remove();
		attempt.abort();
		expect(container.children).toEqual([]);
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
		root.unmount();
	});

	it('routes an initial DOM child error to the nearest universal try owner', async () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		root.render(ReverseOwnerScene, {
			theme: 'dark',
			log: (entry) => log.push(entry),
			error: true,
		});
		const region = committedDomRegion(container);
		const dom = mount(region.component as ComponentBody<any>, region.props);
		await flushBridgeWork();

		expect(container.children[0]).toMatchObject({
			type: 'status',
			props: { value: 'caught:reverse dom failed' },
		});
		expect(log).toEqual([]);
		dom.unmount();
		root.unmount();
	});

	it('routes DOM child suspension to the nearest universal pending owner', async () => {
		const { container, root } = objectRoot();
		let resolve!: () => void;
		const thenable = new Promise<void>((done) => {
			resolve = done;
		});
		root.render(ReverseOwnerScene, {
			theme: 'dark',
			log: () => {},
			thenable,
		});
		const region = committedDomRegion(container);
		const dom = mount(region.component as ComponentBody<any>, region.props);
		await flushBridgeWork();
		expect(container.children).toHaveLength(2);
		expect(container.children[0]).toMatchObject({
			type: 'html-region',
			visible: false,
		});
		expect(container.children[1]).toMatchObject({
			type: 'status',
			props: { value: 'pending' },
		});

		resolve();
		await thenable;
		await flushBridgeWork();
		expect(container.children).toHaveLength(1);
		expect(container.children[0]).toMatchObject({
			type: 'html-region',
			visible: true,
		});
		dom.unmount();
		root.unmount();
	});

	it('reports an error of the fallback itself once while a DOM child in it suspends', async () => {
		const errors: string[] = [];
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver(), {
			onUncaughtError: (error) => void errors.push((error as Error).message),
		});
		const never = new Promise<never>(() => {});
		let fail!: (failed: boolean) => void;
		let renders = 0;
		const Content = defineUniversalComponent('object', () => use(never));
		const Fallback = defineUniversalComponent('object', () => {
			const [failed, setFailed] = useState(false, 'failed');
			fail = setFailed;
			renders++;
			if (failed) throw new Error(`failed in render ${renders}`);
			return universalValue(reverseRegionPlan, [
				rendererRegion('object', 'dom', ReverseOwnerDom, { log() {}, thenable: never }),
			]);
		});
		const Scene = defineUniversalComponent('object', () =>
			universalTry(
				() => universalComponent('object', Content, {}),
				() => universalComponent('object', Fallback, {}),
			),
		);
		root.render(Scene, {});
		const region = committedDomRegion(container);
		const dom = mount(region.component as ComponentBody<any>, region.props);
		await flushBridgeWork();
		renders = 0;
		fail(true);
		await flushBridgeWork();
		expect(errors).toEqual(['failed in render 1']);
		expect(container.children).toMatchObject([{ type: 'html-region', visible: true }]);
		dom.unmount();
		root.unmount();
	});

	it('retains transition updates owned by a renderer region while its try arm is pending', async () => {
		const { container, root } = objectRoot();
		const pending = deferred<void>();
		let update!: (value: number) => void;
		root.render(ReverseOwnerScene, {
			theme: 'dark',
			log: () => {},
			thenable: pending.promise,
			captureUpdate(value) {
				update = value;
			},
		});
		const first = committedDomRegion(container);
		const dom = mount(first.component as ComponentBody<any>, first.props);
		await flushBridgeWork();
		expect(container.children[0].visible).toBe(false);

		startTransition(() => update(1));
		await flushBridgeWork();
		expect((committedDomRegion(container).props as any).count).toBe(0);

		pending.resolve();
		await pending.promise;
		await settle();
		expect(container.children).toHaveLength(1);
		expect((committedDomRegion(container).props as any).count).toBe(1);

		dom.unmount();
		root.unmount();
	});

	it.each([
		['settles blocked transitions when an unrelated retained replay throws', false],
		['keeps blocked transitions when that replay throws behind its own fallback', true],
	] as const)('%s', async (_name, behindFallback) => {
		const controlled = controlledObjectRoot();
		const routed = deferred<void>();
		let rejectReplay!: (error: Error) => void;
		const replayFailure = new Promise<string>((_resolve, reject) => {
			rejectReplay = reject;
		});
		let updateCount!: (value: number) => void;
		let suspendReplay!: () => void;
		let captured!: RendererRegion<any>;
		const Scene = defineUniversalComponent('object', () => [
			universalTry(
				() => {
					const [count, setCount] = useState(0, 'blocked-count');
					updateCount = setCount;
					captured = rendererRegion('object', 'dom', ReverseOwnerDom, {
						log() {},
						thenable: routed.promise,
						count,
					});
					return universalValue(reverseRegionPlan, [captured]);
				},
				() => universalValue(reverseStatusPlan, ['routed-pending']),
			),
			universalTry(
				() => {
					const [resource, setResource] = useState<Promise<string>>(
						fulfilled('ready'),
						'replay-resource',
					);
					suspendReplay = () => setResource(replayFailure);
					return universalValue(reverseStatusPlan, [use(resource)]);
				},
				behindFallback ? () => universalValue(reverseStatusPlan, ['local-pending']) : null,
			),
		]);
		const flushControlled = () => {
			for (let count = 0; controlled.scheduled.length > 0; count++) {
				if (count === 25) throw new Error('Controlled boundary scheduler did not stabilize.');
				controlled.scheduled.shift()!();
			}
		};

		controlled.root.render(Scene, undefined);
		const dom = mount(captured.component as ComponentBody<any>, captured.props);
		await flushBridgeWork();
		flushControlled();
		expect(controlled.container.children[0]).toMatchObject({
			type: 'html-region',
			visible: false,
		});

		startTransition(() => updateCount(1));
		flushControlled();
		expect((committedDomRegion(controlled.container).props as any).count).toBe(0);

		const PendingProbe = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			return universalValue(reverseStatusPlan, [pending]);
		});
		const probe = objectRoot();
		probe.root.render(PendingProbe, undefined);
		expect(probe.container.children[0].props.value).toBe(true);

		suspendReplay();
		flushControlled();
		rejectReplay(new Error('unrelated replay failed'));
		await replayFailure.catch(() => undefined);
		await Promise.resolve();
		expect(controlled.scheduled).not.toHaveLength(0);
		expect(() => controlled.scheduled.shift()!()).toThrow('unrelated replay failed');
		await flushBridgeWork();
		if (behindFallback) {
			routed.resolve();
			await flushBridgeWork();
			flushControlled();
			await hostTask();
			await flushBridgeWork();
			expect(controlled.container.children[0].visible).toBe(true);
			expect((committedDomRegion(controlled.container).props as any).count).toBe(1);
		}
		expect(probe.container.children[0].props.value).toBe(false);

		probe.root.unmount();
		dom.unmount();
		controlled.root.unmount();
	});

	it('automatically unmounts a committed DOM child root exactly once', () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		root.render(ReverseOwnerScene, { theme: 'dark', log: (entry) => log.push(entry) });
		const region = committedDomRegion(container);
		const dom = mount(region.component as ComponentBody<any>, region.props);
		expect(log).toEqual(['dom-layout']);

		root.unmount();
		expect(dom.html()).toBe('');
		expect(log).toEqual(['dom-layout', 'dom-cleanup']);
		dom.unmount();
		expect(log).toEqual(['dom-layout', 'dom-cleanup']);
	});

	it('routes DOM effect cleanup and ref attachment faults through the universal owner', async () => {
		for (const fault of ['cleanup', 'ref'] as const) {
			const { container, root } = objectRoot();
			const log: string[] = [];
			const hostRef =
				fault === 'ref'
					? (value: unknown) => {
							if (value !== null) throw new Error('reverse dom ref failed');
						}
					: undefined;
			root.render(ReverseOwnerScene, {
				theme: 'dark',
				log: (entry) => log.push(entry),
				throwCleanup: fault === 'cleanup',
				hostRef,
			});
			const first = committedDomRegion(container);
			const body = first.component as ComponentBody<any>;
			const dom = mount(body, first.props);

			if (fault === 'cleanup') {
				root.render(ReverseOwnerScene, {
					theme: 'dark',
					log: (entry) => log.push(entry),
					version: 1,
					throwCleanup: false,
				});
				dom.update(body, committedDomRegion(container).props);
			}
			await flushBridgeWork();
			expect(container.children[0]).toMatchObject({
				type: 'status',
				props: {
					value:
						fault === 'cleanup'
							? 'caught:reverse dom cleanup failed'
							: 'caught:reverse dom ref failed',
				},
			});
			dom.unmount();
			root.unmount();
		}
	});
});

describe('transitions in a universal root inside a DOM boundary', () => {
	const scenePlan = universalPlan('object', {
		kind: 'host',
		type: 'scene',
		bindings: [
			['value', 0],
			['pending', 1],
		],
	});

	async function drainMicrotasks(): Promise<void> {
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	}

	it('renders transition work in a host task after the urgent commit', async () => {
		const clock = installTestClock();
		try {
			let start!: (value: string) => void;
			const Scene = defineUniversalComponent('object', () => {
				const [value, setValue] = useState('a', 'value');
				const [pending, startPending] = useTransition('pending');
				start = (next) => startPending(() => setValue(next));
				return universalValue(scenePlan, [value, pending]);
			});
			const { container, root } = objectRoot();
			const mounted = mount(UniversalPendingBoundaryFixture, { root, component: Scene });
			expect(container.children[0].props).toMatchObject({ value: 'a', pending: false });

			start('b');
			await drainMicrotasks();
			// The urgent commit can paint before the transition renders.
			expect(container.children[0].props).toMatchObject({ value: 'a', pending: true });

			await clock.advance(0);
			expect(container.children[0].props).toMatchObject({ value: 'b', pending: false });
			mounted.unmount();
		} finally {
			clock.uninstall();
		}
	});

	// The DOM slices a transition on real time (~5 ms a slice), so these rows
	// burn real time, as the DOM's own interruptible-transition tests do.
	const rowPlan = universalPlan('object', {
		kind: 'host',
		type: 'row',
		bindings: [
			['id', 0],
			['label', 1],
		],
	});

	function burn(ms: number): void {
		const end = performance.now() + ms;
		while (performance.now() < end) {
			// Cross the DOM's slice budget.
		}
	}

	async function waitFor(predicate: () => boolean): Promise<void> {
		for (let task = 0; task < 200; task++) {
			if (predicate()) return;
			await hostTask();
		}
		throw new Error('waitFor timed out');
	}

	/**
	 * A scene whose transition grows a list of rows that each cost 2 ms, so it
	 * spans several DOM slices. `onRow` runs as each row renders.
	 */
	function rowsScene(onRow: (index: number) => void = () => {}) {
		let grow!: (count: number) => void;
		let relabel!: (label: string) => void;
		const Row = defineUniversalComponent('object', (props: { index: number; label: string }) => {
			burn(2);
			onRow(props.index);
			return universalValue(rowPlan, [`r${props.index}`, props.label]);
		});
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(1, 'count');
			const [label, setLabel] = useState('a', 'label');
			grow = (next) => startTransition(() => setCount(next));
			relabel = setLabel;
			const rows = [];
			for (let index = 0; index < count; index++) {
				rows.push(universalComponent('object', Row, { index, label }, `r${index}`));
			}
			return rows;
		});
		return {
			Scene,
			grow: (count: number) => grow(count),
			relabel: (label: string) => relabel(label),
		};
	}

	function rows(container: ReturnType<typeof createObjectContainer>): string[] {
		return container.children.map((child) => `${child.props.id}:${child.props.label}`);
	}

	function expected(count: number, label: string): string[] {
		return Array.from({ length: count }, (_, index) => `r${index}:${label}`);
	}

	it('commits a transition beside a panel that already shows its fallback', async () => {
		const first = Promise.resolve('first');
		const second = deferred<string>();
		let reload!: () => void;
		let navigate!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState(first, 'resource');
			const [page, setPage] = useState('home', 'page');
			reload = () => setResource(second.promise);
			navigate = () => startTransition(() => setPage('next'));
			return [
				universalTry(
					() => universalValue(rowPlan, ['panel', use(resource)]),
					() => universalValue(rowPlan, ['fallback', page]),
				),
				universalValue(rowPlan, ['page', page]),
			];
		});
		const { container, root } = objectRoot();
		const mounted = mount(UniversalPendingBoundaryFixture, { root, component: Scene });
		await vi.waitFor(() => expect(rows(container)).toEqual(['panel:first', 'page:home']));
		reload();
		await vi.waitFor(() => expect(rows(container)).toContain('fallback:home'));

		navigate();
		await vi.waitFor(() => expect(rows(container)).toContain('page:next'));
		expect(rows(container)).toContain('fallback:next');
		second.resolve('second');
		await vi.waitFor(() => expect(rows(container)).toEqual(['panel:second', 'page:next']));
		mounted.unmount();
	});

	it('time-slices a transition with the DOM and publishes it after its last slice', async () => {
		let probing = false;
		let probe: { rows: string[]; rendered: number } | null = null;
		let rendered = 0;
		const scene = rowsScene(() => {
			if (!probing) return;
			rendered++;
			if (rendered !== 1) return;
			// Runs between slices if the render yields to the host.
			void hostTask().then(() => {
				probe = { rows: rows(container), rendered };
			});
		});
		const { container, root } = objectRoot();
		const mounted = mount(UniversalPendingBoundaryFixture, { root, component: scene.Scene });
		expect(rows(container)).toEqual(expected(1, 'a'));

		probing = true;
		scene.grow(12);
		await waitFor(() => rows(container).length === 12);
		expect(rows(container)).toEqual(expected(12, 'a'));
		// The host task ran partway through the render, and saw the committed tree.
		expect(probe).not.toBeNull();
		expect(probe!.rendered).toBeLessThan(12);
		expect(probe!.rows).toEqual(expected(1, 'a'));
		mounted.unmount();
	});

	it('does not commit torn external store readers inside a sliced DOM boundary', async () => {
		let label = 'a';
		let readCount = 0;
		let changedAt = 0;
		let show!: () => void;
		const subscribe = () => () => {};
		const getSnapshot = () => label;
		const Row = defineUniversalComponent('object', (props: { index: number }) => {
			const value = useSyncExternalStore(subscribe, getSnapshot);
			burn(2);
			if (++readCount === 1) {
				void hostTask().then(() => {
					changedAt = readCount;
					label = 'b';
				});
			}
			return universalValue(rowPlan, [`r${props.index}`, value]);
		});
		const Scene = defineUniversalComponent('object', () => {
			const [shown, setShown] = useState(false, 'shown');
			show = () => startTransition(() => setShown(true));
			return shown
				? Array.from({ length: 12 }, (_, index) =>
						universalComponent('object', Row, { index }, `r${index}`),
					)
				: [];
		});
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const commits: string[][] = [];
		const root = createUniversalRoot(container, {
			...baseDriver,
			prepareBatch(target, batch, context) {
				const prepared = baseDriver.prepareBatch(target, batch, context);
				return {
					...prepared,
					apply() {
						prepared.apply();
						if (target.children.length > 0) commits.push(rows(target));
					},
				};
			},
		});
		const mounted = mount(UniversalPendingBoundaryFixture, { root, component: Scene });
		try {
			show();
			await waitFor(() => container.children.length === 12);
			expect(changedAt).toBeGreaterThan(0);
			expect(changedAt).toBeLessThan(12);
			expect(commits).toEqual([expected(12, 'b')]);
		} finally {
			mounted.unmount();
		}
	});

	it('commits urgent work that reaches a paused transition first, then the transition', async () => {
		let urgent: string[] | null = null;
		let interrupted = false;
		const scene = rowsScene((index) => {
			if (index !== 1 || interrupted) return;
			interrupted = true;
			void hostTask().then(async () => {
				scene.relabel('b');
				await flushBridgeWork();
				urgent = rows(container);
			});
		});
		const { container, root } = objectRoot();
		const mounted = mount(UniversalPendingBoundaryFixture, { root, component: scene.Scene });

		scene.grow(12);
		await waitFor(() => rows(container).length === 12);
		expect(urgent).toEqual(expected(1, 'b'));
		expect(rows(container)).toEqual(expected(12, 'b'));
		mounted.unmount();
	});

	it('finishes a paused transition when flushSync drains the DOM', async () => {
		let drained: string[] | null = null;
		let interrupted = false;
		const scene = rowsScene((index) => {
			if (index !== 1 || interrupted) return;
			interrupted = true;
			void hostTask().then(() => {
				flushSync(() => {});
				drained = rows(container);
			});
		});
		const { container, root } = objectRoot();
		const mounted = mount(UniversalPendingBoundaryFixture, { root, component: scene.Scene });

		scene.grow(12);
		await waitFor(() => drained !== null);
		expect(drained).toEqual(expected(12, 'a'));
		mounted.unmount();
	});

	it.each([
		['one scene that gets new props', 1, true, ''],
		['two scenes', 2, false, ''],
		['two scenes that get new props', 2, true, ''],
		['two scenes in a page that also loads data', 2, false, 'loads'],
		['two scenes in a page that changes', 2, false, 'changes'],
	])(
		'keeps %s on screen while a transition of each loads data',
		async (_, count, newProps, page) => {
			const select: Array<(item: Promise<string>) => void> = [];
			let setPage!: (page: { title: string; wait: Promise<void> | null }) => void;
			const Scene = defineUniversalComponent(
				'object',
				(props: { index: number; title: string }) => {
					const [item, setItem] = useState<Promise<string> | null>(null, 'item');
					select[props.index] = (next) => startTransition(() => setItem(next));
					return universalValue(rowPlan, [props.title, item === null ? 'none' : use(item)]);
				},
			);
			const scenes = Array.from({ length: count }, objectRoot);
			const shown = () => scenes.map(({ container }) => rows(container).join());
			const mounted = mount(UniversalScenesFixture, {
				roots: scenes.map(({ root }) => root),
				component: Scene,
				newProps,
				captureUpdate: (update: typeof setPage) => (setPage = update),
			});
			const pageData = deferred<void>();
			const items = scenes.map(() => deferred<string>());
			for (const [index, item] of items.entries()) {
				select[index](item.promise);
				await settle();
			}
			const wait = page === 'loads' ? pageData.promise : null;
			if (page !== '') startDomTransition(() => setPage({ title: 'new', wait }));
			await settle();
			// New props show at once. They don't wait for the scene's transition.
			const title = page === 'changes' ? 'new' : 'old';
			expect(shown()).toEqual(scenes.map(() => `${title}:none`));

			for (const [index, item] of items.entries()) {
				item.resolve(`item ${index}`);
				// A transition of the page holds those of its scenes until it can show.
				if (page !== 'loads') await waitFor(() => shown()[index] === `${title}:item ${index}`);
			}
			pageData.resolve();
			const last = page === '' ? 'old' : 'new';
			await waitFor(() => shown().every((row, index) => row === `${last}:item ${index}`));
			mounted.unmount();
		},
	);

	it('unmounts cleanly while a transition render is paused', async () => {
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			let unmounted = false;
			const scene = rowsScene((index) => {
				if (index !== 1 || unmounted) return;
				unmounted = true;
				void hostTask().then(() => mounted.unmount());
			});
			const { container, root } = objectRoot();
			const mounted = mount(UniversalPendingBoundaryFixture, { root, component: scene.Scene });

			scene.grow(12);
			await waitFor(() => unmounted && container.children.length === 0);
			await settle();
			expect(container.children).toEqual([]);
			expect(errors).not.toHaveBeenCalled();
		} finally {
			errors.mockRestore();
		}
	});

	it.each([
		['a sibling waits', 'gets its data'],
		['a sibling waits', 'reads a store that changes'],
		['its Activity is hidden', 'gets its data'],
	])('renders nothing while %s and a panel %s', async (reason, change) => {
		const { createStore } = await import('octane/signals/client');
		const store = createStore<Promise<string>>(new Promise(() => {}));
		const panelData = deferred<string>();
		const siblingData = deferred<void>();
		let rendered = 0;
		let openPanel!: () => void;
		let setSuspend!: (value: boolean) => void;
		const Panel = defineUniversalComponent('object', () =>
			universalValue(rowPlan, [
				'panel',
				use(change === 'gets its data' ? panelData.promise : use(store)),
			]),
		);
		const Scene = defineUniversalComponent('object', () => {
			// Without this limit, a scene that keeps rendering in microtasks hangs the test.
			if (++rendered > 100) throw new Error('The scene renders without end.');
			const [open, setOpen] = useState(false, 'open');
			openPanel = () => setOpen(true);
			return universalTry(
				() => (open ? universalComponent('object', Panel, {}) : null),
				() => universalValue(rowPlan, ['panel', 'loading']),
			);
		});
		const { container, root } = objectRoot();
		const scene = { root, component: Scene };
		// Showing this Activity doesn't render the boundary inside it.
		const MemoBoundary = memo(UniversalPendingBoundaryFixture);
		const ActivityPage = ({ mode }: { mode: 'visible' | 'hidden' }) =>
			createElement(Activity, { mode }, createElement(MemoBoundary, scene));
		const hasSibling = reason === 'a sibling waits';
		const mounted = hasSibling
			? mount(UniversalSuspendingSiblingFixture, {
					...scene,
					wait: siblingData.promise,
					captureUpdate: (update: typeof setSuspend) => (setSuspend = update),
				})
			: mount(ActivityPage, { mode: 'visible' });
		openPanel();
		await settle();
		if (hasSibling) setSuspend(true);
		else mounted.update(ActivityPage, { mode: 'hidden' });
		await settle();

		rendered = 0;
		if (change === 'gets its data') panelData.resolve('ready');
		else store.set(Promise.resolve('ready'));
		await new Promise((done) => setTimeout(done, 30));
		expect(rendered).toBe(0);
		expect(rows(container)).toEqual(['panel:loading']);

		if (hasSibling) siblingData.resolve();
		else mounted.update(ActivityPage, { mode: 'visible' });
		await vi.waitFor(() => expect(rows(container)).toEqual(['panel:ready']));
		await settle();
		// The store's new promise is first read now, so the panel waits once more.
		expect(rendered).toBe(change === 'gets its data' ? 1 : 2);
		mounted.unmount();
	});

	it('routes a throw from a later slice to the DOM boundary around the root', async () => {
		const scene = rowsScene((index) => {
			if (index === 10) throw new Error('row 10 failed');
		});
		const { container, root } = objectRoot();
		const mounted = mount(UniversalBoundaryFixture, {
			root,
			component: scene.Scene,
			childProps: undefined,
			theme: 'light',
			log() {},
			failAfterPrepare: false,
		});

		scene.grow(12);
		await waitFor(() => mounted.container.querySelector('.caught') !== null);
		expect(mounted.find('.caught').textContent).toBe('caught: row 10 failed');
		mounted.unmount();
		expect(container.children).toEqual([]);
	});

	// The DOM discards the paused render; its cleanup aborts the root's attempt,
	// and the DOM's next render of the boundary renders the requeued transition.
	it.each([
		['the same props', {}],
		['new props', { childProps: { extra: '+' } }],
		['a new context value', { theme: 'dark' }],
	] as const)(
		'lands a paused transition after an urgent DOM render with %s discards it',
		async (_name, change: { childProps?: { extra: string }; theme?: string }) => {
			const label = `${change.theme ?? 'light'}${change.childProps?.extra ?? ''}`;
			let interrupted = false;
			let midRender: number | null = null;
			let rendered = 0;
			let grow!: (count: number) => void;
			const Row = defineUniversalComponent('object', (props: { index: number; label: string }) => {
				burn(2);
				rendered++;
				if (props.index === 1 && !interrupted) {
					interrupted = true;
					void hostTask().then(() => {
						midRender = rendered;
						mounted.root.render(UniversalBoundaryFixture, { ...base, ...change });
					});
				}
				return universalValue(rowPlan, [`r${props.index}`, props.label]);
			});
			const Scene = defineUniversalComponent('object', (props: { extra: string } | undefined) => {
				const [count, setCount] = useState(1, 'count');
				const theme = String(useContext(UniversalTheme));
				grow = (next) => startTransition(() => setCount(next));
				const rows = [];
				for (let index = 0; index < count; index++) {
					const rowLabel = `${theme}${props?.extra ?? ''}`;
					rows.push(universalComponent('object', Row, { index, label: rowLabel }, `r${index}`));
				}
				return rows;
			});
			const { container, root } = objectRoot();
			const base = {
				root,
				component: Scene,
				childProps: undefined,
				theme: 'light',
				log() {},
				failAfterPrepare: false,
			};
			const mounted = mount(UniversalBoundaryFixture, base);

			grow(12);
			await waitFor(() => rows(container)[11] === `r11:${label}`);
			await settle();
			expect(midRender).not.toBeNull();
			expect(midRender!).toBeLessThan(12);
			expect(rows(container)).toEqual(expected(12, label));
			mounted.unmount();
		},
	);

	it.each([
		['gets its data', 'an urgent update'],
		['gets its data', 'a DOM transition that replaces a waiting transition'],
		['reads a store that changes', 'an urgent update'],
		[
			'gets its data together with the old page',
			'a DOM transition that replaces a waiting transition',
		],
	])('renders nothing when a panel %s while %s makes the scene wait', async (change, cause) => {
		const { createStore } = await import('octane/signals/client');
		const store = createStore<Promise<string>>(new Promise(() => {}));
		let rendered = 0;
		let openPanel!: () => void;
		let setPage!: (page: Promise<string>) => void;
		const panelData = deferred<string>();
		const oldPageData = deferred<string>();
		const pageData = deferred<string>();
		const Panel = defineUniversalComponent('object', () =>
			universalValue(rowPlan, [
				'panel',
				use(change === 'reads a store that changes' ? use(store) : panelData.promise),
			]),
		);
		const Scene = defineUniversalComponent('object', () => {
			// Without this limit, a scene that keeps rendering in microtasks hangs the test.
			if (++rendered > 100) throw new Error('The scene renders without end.');
			const [open, setOpen] = useState(false, 'open');
			const [page, updatePage] = useState<Promise<string> | null>(null, 'page');
			openPanel = () => setOpen(true);
			setPage = updatePage;
			return [
				universalValue(rowPlan, ['page', page === null ? 'old' : use(page)]),
				universalTry(
					() => (open ? universalComponent('object', Panel, {}) : null),
					() => universalValue(rowPlan, ['panel', 'loading']),
				),
			];
		});
		const { container, root } = objectRoot();
		const mounted = mount(UniversalPendingBoundaryFixture, { root, component: Scene });
		openPanel();
		await settle();
		expect(rows(container)).toEqual(['page:old', 'panel:loading']);

		if (cause === 'an urgent update') {
			setPage(pageData.promise);
		} else {
			startTransition(() => setPage(oldPageData.promise));
			await settle();
			startDomTransition(() => setPage(pageData.promise));
		}
		if (change === 'gets its data together with the old page') {
			panelData.resolve('ready');
			oldPageData.resolve('old');
		}
		await waitFor(() => mounted.container.querySelector('.projected-pending') !== null);

		rendered = 0;
		if (change === 'gets its data') panelData.resolve('ready');
		else if (change === 'reads a store that changes') store.set(Promise.resolve('ready'));
		await new Promise((done) => setTimeout(done, 30));
		expect(rendered).toBe(0);

		pageData.resolve('new');
		// The DOM keeps a fallback up for a moment before it reveals the content.
		await vi.waitFor(() =>
			expect(mounted.container.querySelector('.projected-pending')).toBeNull(),
		);
		expect(rows(container)).toEqual(['page:new', 'panel:ready']);
		mounted.unmount();
	});

	it.each(['the scene updates', 'another DOM transition replaces it'])(
		"shows a panel's data while a DOM transition makes the scene wait and %s",
		async (event) => {
			let update!: () => void;
			let setPage!: (page: Promise<string>) => void;
			const panelData = deferred<string>();
			const Panel = defineUniversalComponent('object', () =>
				universalValue(rowPlan, ['panel', use(panelData.promise)]),
			);
			const Scene = defineUniversalComponent(
				'object',
				(props: { version: 0 | Promise<string> }) => {
					const [updates, setUpdates] = useState(0, 'updates');
					update = () => setUpdates(updates + 1);
					return [
						universalValue(rowPlan, ['page', props.version === 0 ? 'old' : use(props.version)]),
						universalTry(
							() => (updates > 0 ? universalComponent('object', Panel, {}) : null),
							() => universalValue(rowPlan, ['panel', 'loading']),
						),
					];
				},
			);
			const { container, root } = objectRoot();
			const mounted = mount(UniversalSchedulerBridgeApp, {
				root,
				component: Scene,
				captureUpdate: (setVersion: typeof setPage) => (setPage = setVersion),
			});
			update();
			await settle();
			startDomTransition(() => setPage(new Promise(() => {})));
			await settle();
			if (event === 'the scene updates') update();
			else startDomTransition(() => setPage(new Promise(() => {})));
			await settle();
			expect(rows(container)).toEqual(['page:old', 'panel:loading']);

			// The old page stays on screen, so the panel doesn't wait for the new one.
			panelData.resolve('ready');
			await settle();
			expect(rows(container)).toEqual(['page:old', 'panel:ready']);
			mounted.unmount();
		},
	);

	it('waits with a DOM transition a sibling suspends instead of rendering the scene again', async () => {
		let rendered = 0;
		let resolve!: () => void;
		const wait = new Promise<void>((accept) => (resolve = accept));
		let setSuspend!: (value: boolean) => void;
		const scene = rowsScene(() => rendered++);
		const { container, root } = objectRoot();
		const mounted = mount(UniversalSuspendingSiblingFixture, {
			root,
			component: scene.Scene,
			wait,
			captureUpdate: (update: typeof setSuspend) => (setSuspend = update),
		});
		rendered = 0;

		// One DOM transition renders the scene's transition and suspends on the sibling.
		scene.grow(12);
		startDomTransition(() => setSuspend(true));
		await waitFor(() => rendered === 12);
		for (let task = 0; task < 20; task++) await hostTask();
		// The held DOM transition keeps the old screen and renders nothing more
		// until the sibling's promise settles.
		expect(rendered).toBe(12);
		expect(rows(container)).toEqual(expected(1, 'a'));
		expect(mounted.container.querySelector('.projected-pending')).toBeNull();

		resolve();
		await waitFor(() => rows(container).length === 12);
		expect(rows(container)).toEqual(expected(12, 'a'));
		expect(mounted.find('.after').textContent).toBe('after');
		mounted.unmount();
	});

	it('requests the data of a waiting panel once when the DOM discards the retry of a transition', async () => {
		const data = deferred<string>();
		const page = deferred<string>();
		const wait = deferred<string>();
		let requests = 0;
		let open!: () => void;
		let navigate!: () => void;
		let setSuspend!: (value: boolean) => void;
		const Content = defineUniversalComponent('object', () => {
			const request = useMemo(
				() => {
					requests++;
					return data.promise.then((value) => value);
				},
				[],
				'request',
			);
			return universalValue(rowPlan, ['panel', use(request)]);
		});
		const Panel = defineUniversalComponent('object', () => {
			const [isOpen, setOpen] = useState(false, 'open');
			open = () => setOpen(true);
			if (!isOpen) return null;
			return universalTry(
				() => universalComponent('object', Content, {}),
				() => universalValue(rowPlan, ['panel', 'loading']),
			);
		});
		const Page = defineUniversalComponent('object', () => {
			const [next, setNext] = useState(false, 'next');
			navigate = () => startTransition(() => setNext(true));
			return universalValue(rowPlan, ['page', next ? use(page.promise) : 'home']);
		});
		const Scene = defineUniversalComponent('object', () =>
			[Panel, Page].map((child) => universalComponent('object', child, {})),
		);
		const { container, root } = objectRoot();
		const mounted = mount(UniversalSuspendingSiblingFixture, {
			root,
			component: Scene,
			wait: wait.promise,
			captureUpdate: (update: typeof setSuspend) => (setSuspend = update),
		});
		open();
		await settle();
		navigate();
		await settle();
		expect(rows(container)).toEqual(['panel:loading', 'page:home']);

		// The DOM render that retries the transition suspends on the sibling.
		page.resolve('next');
		await Promise.resolve();
		setSuspend(true);
		await settle();
		wait.resolve('ready');
		data.resolve('ready');
		await vi.waitFor(() => expect(rows(container)).toEqual(['panel:ready', 'page:next']));
		expect(requests).toBe(1);
		mounted.unmount();
	});

	it('routes a later-slice throw to the DOM @catch when a sibling throws in the same render', async () => {
		const uncaught: unknown[] = [];
		let setFail!: (value: boolean) => void;
		const scene = rowsScene((index) => {
			if (index === 10) throw new Error('row 10 failed');
		});
		const { container, root } = objectRoot();
		const element = document.createElement('div');
		document.body.appendChild(element);
		const domRoot = createRoot(element, { onUncaughtError: (error) => uncaught.push(error) });
		try {
			flushSync(() =>
				domRoot.render(UniversalThrowingSiblingFixture, {
					root,
					component: scene.Scene,
					captureUpdate: (update: typeof setFail) => (setFail = update),
				}),
			);

			// The scene's render yields before row 10, then the sibling throws in the
			// same pass. The @try catches it, and the scene's remaining slices never run.
			scene.grow(12);
			startDomTransition(() => setFail(true));
			await waitFor(() => element.querySelector('.caught') !== null || uncaught.length !== 0);
			await settle();
			expect(uncaught).toEqual([]);
			expect(element.querySelector('.caught')!.textContent).toBe('caught: later sibling failed');
			expect(container.children).toEqual([]);
		} finally {
			domRoot.unmount();
			element.remove();
		}
	});

	/** A scene that shows `value`, and waits for `load` to show 'b'. */
	function waitingScene(load: Promise<string> | null) {
		const rendered: string[] = [];
		let open!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [value, setValue] = useState('a', 'value');
			const [pending, startPending] = useTransition('pending');
			open = () => startPending(() => setValue('b'));
			rendered.push(value);
			return universalValue(scenePlan, [
				value === 'b' && load !== null ? use(load) : value,
				pending,
			]);
		});
		return { Scene, rendered, open: () => open() };
	}

	async function hostTasks(count: number): Promise<void> {
		for (let task = 0; task < count; task++) await hostTask();
	}

	it.each(['scene', 'sibling'])(
		'keeps a waiting transition when a DOM sibling waits in the same transition (%s data first)',
		async (first) => {
			const load = deferred<string>();
			const wait = deferred<void>();
			let setSuspend!: (value: boolean) => void;
			const scene = waitingScene(load.promise);
			const { container, root } = objectRoot();
			const mounted = mount(UniversalSuspendingSiblingFixture, {
				root,
				component: scene.Scene,
				wait: wait.promise,
				captureUpdate: (update: typeof setSuspend) => (setSuspend = update),
			});

			scene.open();
			startDomTransition(() => setSuspend(true));
			await hostTasks(20);
			expect(container.children[0].props).toEqual({ value: 'a', pending: true });

			scene.rendered.length = 0;
			if (first === 'scene') load.resolve('b');
			else wait.resolve();
			await hostTasks(20);
			expect(container.children[0].props).toEqual({ value: 'a', pending: true });

			if (first === 'scene') wait.resolve();
			else load.resolve('b');
			await waitFor(() => container.children[0].props['value'] === 'b');
			expect(container.children[0].props).toEqual({ value: 'b', pending: false });
			// The DOM's retry renders the update itself, not the old scene first.
			expect(new Set(scene.rendered)).toEqual(new Set(['b']));
			mounted.unmount();
		},
	);

	it.each(['no data', 'data'])(
		'keeps a transition of a hidden scene until it is shown, rendering it once (%s)',
		async (needs) => {
			const load = deferred<string>();
			const scene = waitingScene(needs === 'data' ? load.promise : null);
			const { container, root } = objectRoot();
			const props = { root, component: scene.Scene };
			const mounted = mount(UniversalActivityBoundaryFixture, { ...props, mode: 'visible' });
			mounted.update(UniversalActivityBoundaryFixture, { ...props, mode: 'hidden' });

			scene.rendered.length = 0;
			scene.open();
			await hostTasks(40);
			expect(scene.rendered.filter((value) => value === 'b')).toHaveLength(1);

			load.resolve('b');
			await hostTasks(20);
			mounted.update(UniversalActivityBoundaryFixture, { ...props, mode: 'visible' });
			await waitFor(() => container.children[0].props['value'] === 'b');
			expect(container.children[0].props).toEqual({ value: 'b', pending: false });
			mounted.unmount();
		},
	);

	/** A scene with an urgent update, `rename`, and a transition, `select`. Either can load data. */
	function itemScene(slow = false) {
		type Text = string | Promise<string>;
		const shown: string[] = [];
		let rename!: (title: Text) => void;
		let select!: (item: Text) => void;
		const read = (text: Text) => (typeof text === 'string' ? text : use(text));
		const Item = defineUniversalComponent(
			'object',
			(props: { title: Text; item: Text; pending: boolean }) => {
				const value = `${read(props.title)},${read(props.item)}`;
				useLayoutEffect(() => void shown.push(value), [value], 'shown');
				return universalValue(scenePlan, [value, props.pending]);
			},
		);
		const Scene = defineUniversalComponent('object', () => {
			const [title, setTitle] = useState<Text>('old', 'title');
			const [item, setItem] = useState<Text>('none', 'item');
			const [pending, startPending] = useTransition('pending');
			rename = setTitle;
			select = (next) => startPending(() => setItem(next));
			// Costs more than a DOM slice, so a transition yields before it reads the data.
			if (slow) burn(8);
			return universalComponent('object', Item, { title, item, pending });
		});
		return {
			Scene,
			shown,
			rename: (title: Text) => rename(title),
			select: (item: Text) => select(item),
		};
	}

	/** In real time: the DOM delays content that replaces a fallback. */
	async function waitForScene(
		{ children }: ReturnType<typeof createObjectContainer>,
		value: string,
		pending: boolean,
	): Promise<void> {
		await vi.waitFor(() => expect(children[0].props).toEqual({ value, pending }));
	}

	describe.each(['a DOM sibling waits', 'an Activity is hidden'])('while %s', (cause) => {
		/** Mounts the scene and hides it. */
		function hiddenScene() {
			const scene = itemScene();
			const { container, root } = objectRoot();
			const wait = deferred<void>();
			let setSuspend!: (value: boolean) => void;
			const props = {
				root,
				component: scene.Scene,
				wait: wait.promise,
				captureUpdate: (update: typeof setSuspend) => (setSuspend = update),
			};
			const sibling = cause === 'a DOM sibling waits';
			const Fixture = sibling
				? UniversalSuspendingSiblingFixture
				: UniversalActivityBoundaryFixture;
			const mounted = mount(Fixture as any, { ...props, mode: 'visible' });
			if (sibling) flushSync(() => setSuspend(true));
			else mounted.update(Fixture as any, { ...props, mode: 'hidden' });
			return {
				...scene,
				container,
				show() {
					if (sibling) wait.resolve();
					else mounted.update(Fixture as any, { ...props, mode: 'visible' });
				},
				unmount: mounted.unmount,
			};
		}

		it.each(['before', 'after'])(
			'keeps an urgent update made %s a transition that still waits',
			async (order) => {
				const load = deferred<string>();
				const view = hiddenScene();
				if (order === 'before') view.rename('new');
				view.select(load.promise);
				await hostTasks(10);
				if (order === 'after') view.rename('new');
				await hostTasks(10);

				view.show();
				await waitForScene(view.container, 'new,none', true);
				load.resolve('item');
				await waitForScene(view.container, 'new,item', false);
				view.unmount();
			},
		);

		it('shows an urgent update together with a transition that is ready', async () => {
			const load = deferred<string>();
			const view = hiddenScene();
			view.rename('new');
			view.select(load.promise);
			await hostTasks(10);
			load.resolve('item');
			await hostTasks(10);

			view.shown.length = 0;
			view.show();
			await waitForScene(view.container, 'new,item', false);
			expect(view.shown).toEqual(['new,item']);
			view.unmount();
		});
	});

	it('keeps an urgent update when a sliced DOM transition shows a scene that still waits', async () => {
		const load = deferred<string>();
		let setSuspend!: (value: boolean) => void;
		const scene = itemScene(true);
		const { container, root } = objectRoot();
		const mounted = mount(UniversalSuspendingSiblingFixture, {
			root,
			component: scene.Scene,
			wait: new Promise(() => {}),
			captureUpdate: (update: typeof setSuspend) => (setSuspend = update),
		});
		flushSync(() => setSuspend(true));
		scene.rename('new');
		scene.select(load.promise);
		await hostTasks(20);

		startDomTransition(() => setSuspend(false));
		await waitForScene(container, 'new,none', true);
		load.resolve('item');
		await waitForScene(container, 'new,item', false);
		mounted.unmount();
	});

	it('shows an urgent update once its data is there, although a transition still waits', async () => {
		const title = deferred<string>();
		const item = deferred<string>();
		const scene = itemScene();
		const { container, root } = objectRoot();
		const props = { root, component: scene.Scene };
		const mounted = mount(UniversalPendingBoundaryFixture, props);
		scene.rename(title.promise);
		await hostTasks(10);
		scene.select(item.promise);
		await hostTasks(10);
		// The page around the scene renders again.
		mounted.update(UniversalPendingBoundaryFixture, props);
		await hostTasks(10);

		title.resolve('new');
		await waitForScene(container, 'new,none', true);
		item.resolve('item');
		await waitForScene(container, 'new,item', false);
		mounted.unmount();
	});

	it.each(['the same', 'new'])(
		'does not render a scene that gets %s props over and over while its @try loads data',
		async (kind) => {
			const wait = deferred<void>();
			let setWait!: (wait: Promise<void>) => void;
			const scene = waitingScene(null);
			const { container, root } = objectRoot();
			const mounted = mount(UniversalScenesFixture, {
				roots: [root],
				component: scene.Scene,
				newProps: kind === 'new',
				captureUpdate() {},
				captureWait: (update: typeof setWait) => (setWait = update),
			});

			scene.rendered.length = 0;
			startDomTransition(() => setWait(wait.promise));
			scene.open();
			await hostTasks(100);
			expect(scene.rendered.length).toBeLessThan(10);

			wait.resolve();
			await waitForScene(container, 'b', false);
			mounted.unmount();
		},
	);

	it('does not render two scenes over and over while they and their page wait in several transitions', async () => {
		type Text = string | Promise<string>;
		const read = (text: Text) => (typeof text === 'string' ? text : use(text));
		const select: Array<(item: Text) => void> = [];
		let setPage!: (page: { title: Text; wait: Promise<void> }) => void;
		let renders = 0;
		const Scene = defineUniversalComponent('object', (props: { index: number; title: Text }) => {
			const [item, setItem] = useState<Text>('none', 'item');
			select[props.index] = setItem;
			renders++;
			return universalValue(rowPlan, [read(props.title), read(item)]);
		});
		const scenes = [0, 1].map(() => ({ Scene, ...objectRoot() }));
		const shown = () => scenes.map(({ container }) => rows(container).join());
		const mounted = mount(UniversalActivityPageFixture, {
			scenes,
			mode: 'visible',
			captureUpdate: (update: typeof setPage) => (setPage = update),
		});
		const item = deferred<string>();
		const wait = deferred<void>();
		const title = deferred<string>();
		startTransition(() => select.forEach((set) => set(item.promise)));
		await hostTasks(40);
		// The first page transition holds the DOM @try, the second one finds it held.
		startDomTransition(() => setPage({ title: 'old', wait: wait.promise }));
		await hostTasks(40);
		startDomTransition(() => setPage({ title: title.promise, wait: wait.promise }));
		await hostTasks(100);
		expect(renders).toBeLessThan(50);
		expect(shown()).toEqual(['old:none', 'old:none']);

		item.resolve('item');
		wait.resolve();
		title.resolve('new');
		await vi.waitFor(() => expect(shown()).toEqual(['new:item', 'new:item']));
		mounted.unmount();
	});

	it('keeps the transitions of two hidden scenes while their page waits for its own', async () => {
		const wait = deferred<void>();
		let setPage!: (page: { title: string; wait: Promise<void> }) => void;
		const scenes = [0, 1].map(() => ({ ...waitingScene(null), ...objectRoot() }));
		const props = { scenes, captureUpdate: (update: typeof setPage) => (setPage = update) };
		const mounted = mount(UniversalActivityPageFixture, { ...props, mode: 'visible' });
		mounted.update(UniversalActivityPageFixture, { ...props, mode: 'hidden' });
		startDomTransition(() => setPage({ title: 'old', wait: wait.promise }));
		await hostTasks(10);

		for (const scene of scenes) scene.rendered.length = 0;
		startTransition(() => scenes.forEach((scene) => scene.open()));
		await hostTasks(100);
		// They wait until they are shown, instead of rendering over and over.
		for (const scene of scenes) expect(scene.rendered.length).toBeLessThan(10);

		wait.resolve();
		mounted.update(UniversalActivityPageFixture, { ...props, mode: 'visible' });
		for (const { container } of scenes) await waitForScene(container, 'b', false);
		mounted.unmount();
	});

	it('finishes a DOM transition that scene transitions interrupt', async () => {
		const load = deferred<string>();
		let set!: (key: string) => void;
		let setSuspend!: (value: boolean) => void;
		// One per render of the scene, each run before the DOM's next slice.
		const interrupts: (() => void)[] = [];
		const Scene = defineUniversalComponent('object', (props: { suspend: boolean }) => {
			const [state, setState] = useState({ data: 0, a: 0, b: 0 }, 'state');
			set = (key) => setState((previous) => ({ ...previous, [key]: 1 }));
			// Costs more than a DOM slice, so the DOM yields before the scene's sibling.
			burn(8);
			const interrupt = interrupts.shift();
			if (interrupt) void hostTask().then(interrupt);
			if (state.data === 1) use(load.promise);
			return universalValue(scenePlan, [`${props.suspend} ${Object.values(state)}`, false]);
		});
		const { container, root } = objectRoot();
		const mounted = mount(UniversalSuspendingSiblingFixture, {
			root,
			component: Scene,
			childProps: (suspend: boolean) => ({ suspend }),
			wait: null,
			captureUpdate: (update: typeof setSuspend) => (setSuspend = update),
		});

		interrupts.push(
			() => load.resolve('ready'),
			() =>
				startDomTransition(() => {
					setSuspend(true);
					set('a');
				}),
			() => startTransition(() => set('b')),
		);
		startTransition(() => set('data'));
		await waitFor(() => container.children[0].props['value'] === 'true 1,1,1');
		mounted.unmount();
	});
});
