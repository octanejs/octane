import { afterEach, describe, expect, it } from 'vitest';
import * as UniversalChildren from '../src/internal/universal-children.js';
import * as Universal from '../src/universal.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

const {
	RenderingPhase,
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	flushLayoutSync,
	flushUniversalAct,
	flushUniversalSync,
	readLayout,
	setLayoutSnapshotTiming,
	startTransition,
} = Universal;

const renderer = {
	id: 'object',
	module: 'octane/universal',
	target: 'universal',
	text: 'host',
	capabilities: ['layout-snapshot', 'visibility'],
} as const;

const source = `
import {
	Activity,
	getPhase,
	use,
	useEffect,
	useLayoutEffect,
	useLayoutSnapshot,
	useRef,
	useState,
} from 'octane';

export function Measured(props) @{
	const ref = useRef(null);
	const width = useLayoutSnapshot(() => {
		props.log?.push('measure ' + getPhase());
		return ref.current?.props.width;
	}, { initial: 0 });
	<box ref={ref} width={props.width} measured={width} />
}

function Ordered(props) @{
	const ref = useRef(null);
	useLayoutEffect(() => { props.log.push('layout ' + props.name); });
	const name = useLayoutSnapshot(() => {
		props.log.push('measure ' + props.name);
		return ref.current?.props.name;
	}, { initial: '' });
	<box ref={ref} name={props.name} measured={name} />
}

export function Pair(props) @{
	<group>
		<Ordered name="a" log={props.log} />
		<Ordered name="b" log={props.log} />
	</group>
}

function useMeasuredName(ref) {
	return useLayoutSnapshot(() => ref.current?.props.name, { initial: '' });
}

export function TwoHooks() @{
	const first = useRef(null);
	const second = useRef(null);
	const a = useMeasuredName(first);
	const b = useMeasuredName(second);
	<group a={a} b={b}>
		<box ref={first} name="first" />
		<box ref={second} name="second" />
	</group>
}

export function Structured(props) @{
	const value = useLayoutSnapshot(() => ({ width: props.width }), {
		initial: { width: 0 },
		equal: (previous, next) => previous.width === next.width,
	});
	<box measured={value.width} />
}

export function WithoutOptions(props) @{
	const value = useLayoutSnapshot(() => props.value);
	<box measured={value} />
}

export function Conditional(props) @{
	let value = 'off';
	if (props.visible) {
		value = useLayoutSnapshot(() => {
			props.log?.push('measure');
			return props.value;
		}, { initial: 'initial' });
	}
	<box measured={value} />
}

export function Phases(props) @{
	props.log.push('render ' + getPhase());
	useLayoutEffect(() => {
		props.log.push('layout ' + getPhase());
		return () => props.log.push('layout cleanup ' + getPhase());
	});
	useEffect(() => {
		props.log.push('passive ' + getPhase());
		props.onPassive?.();
		props.log.push('passive after ' + getPhase());
	});
	<box ref={() => { props.log.push('ref ' + getPhase()); }} onPress={() => props.log.push('event ' + getPhase())} />
}

export function Hidden(props) @{
	<Activity mode={props.mode}>
		<Measured width={props.width} log={props.log} />
	</Activity>
}

function Suspending(props) @{
	if (props.promise) use(props.promise);
	<ready />
}

export function Pending(props) @{
	@try {
		<>
			<Measured width={10} log={props.log} />
			<Suspending promise={props.promise} />
		</>
	} @pending {
		<fallback />
	}
}

export function Throwing(props) @{
	const value = useLayoutSnapshot(() => props.measure(), { initial: 'initial' });
	<box measured={value} />
}

export function Caught(props) @{
	@try {
		<Throwing measure={props.measure} />
	} @catch (error) {
		<failure message={error.message} />
	}
}

export function Counter(props) @{
	const [count, setCount] = useState(0);
	props.expose(setCount);
	<box count={count} />
}
`;

function fixture() {
	return loadCompiledFixtureSource(source, {
		id: '/src/layout-snapshot.object.tsrx',
		mode: 'client',
		compileOptions: { renderer, hmr: false },
		runtimeModules: {
			'octane/universal': Universal,
			'octane/internal/universal-children': UniversalChildren,
		},
	});
}

function createScene() {
	const scheduled: Array<() => void> = [];
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleMicrotask: (callback) => scheduled.push(callback),
	});
	return {
		container,
		root,
		host: () => container.children[0],
		prop: (name: string) => container.children[0].props[name],
		render(component: any, props: object) {
			flushUniversalSync(() => root.render(component, props));
		},
		drain() {
			for (let count = 0; scheduled.length !== 0; count++) {
				if (count === 50) throw new Error('Universal work did not settle.');
				scheduled.shift()!();
			}
		},
	};
}

const { READ, WRITE, IDLE } = RenderingPhase;

describe('universal layout snapshots', () => {
	afterEach(() => setLayoutSnapshotTiming('commit'));

	it('measures the committed host and renders the changed snapshot', () => {
		const { Measured } = fixture();
		const scene = createScene();
		const log: string[] = [];
		scene.render(Measured, { width: 10, log });
		expect(scene.prop('measured')).toBe(10);
		scene.render(Measured, { width: 20, log });
		expect(scene.prop('measured')).toBe(20);
		expect(new Set(log)).toEqual(new Set(['measure ' + READ]));
		scene.root.unmount();
	});

	it('measures after every layout effect of the commit', () => {
		const { Pair } = fixture();
		const scene = createScene();
		const log: string[] = [];
		scene.render(Pair, { log });
		expect(log.slice(0, 4)).toEqual(['layout a', 'layout b', 'measure a', 'measure b']);
		expect(scene.host().children.map((child) => child.props['measured'])).toEqual(['a', 'b']);
		scene.root.unmount();
	});

	it.each(['commit', 'frame'] as const)(
		'keeps one snapshot per custom hook call with %s timing',
		(timing) => {
			setLayoutSnapshotTiming(timing);
			const { TwoHooks } = fixture();
			const scene = createScene();
			scene.render(TwoHooks, {});
			flushLayoutSync();
			expect([scene.prop('a'), scene.prop('b')]).toEqual(['first', 'second']);
			scene.root.unmount();
		},
	);

	it('supports custom equality and omitted options', () => {
		const { Structured, WithoutOptions } = fixture();
		const scene = createScene();
		scene.render(Structured, { width: 5 });
		expect(scene.prop('measured')).toBe(5);
		scene.root.unmount();

		const plain = createScene();
		plain.render(WithoutOptions, { value: 'first' });
		expect(plain.prop('measured')).toBe('first');
		plain.render(WithoutOptions, { value: 'second' });
		expect(plain.prop('measured')).toBe('second');
		plain.root.unmount();
	});

	it('reconnects the same snapshot call after it is conditionally skipped', () => {
		const { Conditional } = fixture();
		const scene = createScene();
		scene.render(Conditional, { visible: true, value: 'first' });
		expect(scene.prop('measured')).toBe('first');
		scene.render(Conditional, { visible: false, value: 'hidden' });
		expect(scene.prop('measured')).toBe('off');
		scene.render(Conditional, { visible: true, value: 'second' });
		expect(scene.prop('measured')).toBe('second');
		scene.root.unmount();
	});

	it('does not measure while Activity is hidden, and measures on reveal', () => {
		const { Hidden } = fixture();
		const scene = createScene();
		const log: string[] = [];
		scene.render(Hidden, { mode: 'hidden', width: 10, log });
		expect(log).toEqual([]);
		expect(scene.prop('measured')).toBe(0);
		scene.render(Hidden, { mode: 'visible', width: 10, log });
		expect(scene.prop('measured')).toBe(10);
		scene.root.unmount();
	});

	it('routes an error thrown while measuring to the nearest @catch', () => {
		const { Caught } = fixture();
		const scene = createScene();
		scene.render(Caught, {
			measure: () => {
				throw new Error('measurement failed');
			},
		});
		expect(scene.host()).toMatchObject({
			type: 'failure',
			props: { message: 'measurement failed' },
		});
		scene.root.unmount();
	});

	it('publishes a measurement while an async transition is pending', async () => {
		const { Measured } = fixture();
		const scene = createScene();
		let finish!: () => void;
		startTransition(() => new Promise<void>((resolve) => (finish = resolve)));
		try {
			scene.render(Measured, { width: 10 });
			expect(scene.prop('measured')).toBe(10);
		} finally {
			finish();
			await Promise.resolve();
			scene.root.unmount();
		}
	});
});

describe('universal layout phases', () => {
	it('reports WRITE for commit work, READ for measurements and IDLE elsewhere', () => {
		const { Phases } = fixture();
		const scene = createScene();
		const log: string[] = [];
		scene.render(Phases, { log });
		scene.drain();
		expect(log).toEqual([
			'render ' + IDLE,
			'ref ' + WRITE,
			'layout ' + WRITE,
			'passive ' + IDLE,
			'passive after ' + IDLE,
		]);
		log.length = 0;
		scene.container.dispatchEvent(scene.host(), 'press', {});
		scene.root.unmount();
		expect(log).toEqual(['event ' + IDLE, 'layout cleanup ' + WRITE, 'ref ' + WRITE]);
	});

	it('reports WRITE for a commit nested in a passive effect, and IDLE around it', () => {
		const { Phases } = fixture();
		const outer = createScene();
		const inner = createScene();
		const log: string[] = [];
		outer.render(Phases, {
			log,
			onPassive: () => inner.root.render(Phases, { log: (log.push('inner'), log) }),
		});
		outer.drain();
		expect(log).toEqual([
			'render ' + IDLE,
			'ref ' + WRITE,
			'layout ' + WRITE,
			'passive ' + IDLE,
			'inner',
			'render ' + IDLE,
			'ref ' + WRITE,
			'layout ' + WRITE,
			'passive after ' + IDLE,
		]);
		outer.root.unmount();
		inner.root.unmount();
	});

	it('does not commit a flushUniversalSync from a readLayout task until the queue has run', () => {
		const { Counter } = fixture();
		const scene = createScene();
		let setCount!: (value: number) => void;
		scene.render(Counter, { expose: (setter: typeof setCount) => (setCount = setter) });
		let inside: unknown;
		readLayout(() => {
			flushUniversalSync(() => setCount(1));
			inside = scene.prop('count');
		});
		flushLayoutSync();
		expect(inside).toBe(0);
		scene.drain();
		expect(scene.prop('count')).toBe(1);
		scene.root.unmount();
	});
});

describe('universal layout snapshots with frame timing', () => {
	afterEach(() => setLayoutSnapshotTiming('commit'));

	it('measures in the layout queue instead of the commit', () => {
		setLayoutSnapshotTiming('frame');
		const { Measured } = fixture();
		const scene = createScene();
		const log: string[] = [];
		scene.render(Measured, { width: 10, log });
		expect(log).toEqual([]);
		expect(scene.prop('measured')).toBe(0);
		flushLayoutSync();
		expect(scene.prop('measured')).toBe(10);
		expect(new Set(log)).toEqual(new Set(['measure ' + READ]));
		scene.root.unmount();
	});

	it('settles snapshots that depend on each other within one flush', () => {
		setLayoutSnapshotTiming('frame');
		const { Pair } = fixture();
		const scene = createScene();
		const log: string[] = [];
		scene.render(Pair, { log });
		expect(log).toEqual(['layout a', 'layout b']);
		flushLayoutSync();
		expect(scene.host().children.map((child) => child.props['measured'])).toEqual(['a', 'b']);
		// The commit that published the snapshots queued another read, which the
		// same flush ran: nothing is left waiting.
		log.length = 0;
		flushLayoutSync();
		expect(log).toEqual([]);
		scene.root.unmount();
	});

	it('does not measure a snapshot unmounted, skipped or hidden before its frame', () => {
		setLayoutSnapshotTiming('frame');
		const { Conditional, Hidden, Measured, Pending } = fixture();
		const log: string[] = [];

		const unmounted = createScene();
		unmounted.render(Measured, { width: 10, log });
		unmounted.root.unmount();

		const skipped = createScene();
		skipped.render(Conditional, { visible: true, value: 'first', log });
		skipped.render(Conditional, { visible: false, value: 'first', log });

		const hidden = createScene();
		hidden.render(Hidden, { mode: 'visible', width: 10, log });
		hidden.render(Hidden, { mode: 'hidden', width: 10, log });

		// The suspended update keeps the committed tree, hidden, without rendering it again.
		const suspended = createScene();
		suspended.render(Pending, { log, promise: null });
		suspended.render(Pending, { log, promise: new Promise(() => {}) });

		flushLayoutSync();
		expect(log).toEqual([]);
		skipped.root.unmount();
		hidden.root.unmount();
		suspended.root.unmount();
	});

	it('is settled by flushUniversalAct', () => {
		setLayoutSnapshotTiming('frame');
		const { Measured } = fixture();
		const scene = createScene();
		flushUniversalAct(() => scene.root.render(Measured, { width: 10 }));
		expect(scene.prop('measured')).toBe(10);
		scene.root.unmount();
	});
});
