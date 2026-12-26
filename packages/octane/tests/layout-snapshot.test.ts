import { describe, expect, it, vi } from 'vitest';
import {
	act,
	createRoot,
	flushSync,
	hydrateRoot,
	setLayoutSnapshotTiming,
	startTransition,
} from '../src/index.js';
import * as Server from 'octane/server';
import { mount } from './_helpers.js';
import { loadCompiledFixtureSource, loadPlainHookFixtureSource } from './_server-fixture.js';
import { installViewTransitionMocks } from './conformance/_helpers/view-transition-mocks.js';

const source = `
"use strong";
import {
	Activity,
	Suspense,
	use,
	useLayoutEffect,
	useLayoutSnapshot,
	useRef,
	useState,
	useTrackedLayoutSnapshot,
} from 'octane';

export function Measured(props) @{
	const ref = useRef(null);
	const value = useLayoutSnapshot(() => ref.current?.getAttribute('data-value'), {
		initial: 'initial',
	});
	<output ref={ref} data-value={props.value}>{value as string}</output>
}

export function WithoutOptions(props) @{
	const value = useLayoutSnapshot(() => props.value);
	<output>{String(value) as string}</output>
}

export function Structured(props) @{
	const value = useLayoutSnapshot(() => ({ value: props.value }), {
		initial: { value: 'initial' },
		equal: (previous, next) => previous.value === next.value,
	});
	<output>{value.value as string}</output>
}

export function FunctionValue(props) @{
	const value = useLayoutSnapshot(() => props.value);
	<output>{String(value === props.value) as string}</output>
}

export function FunctionInitial(props) @{
	const value = useLayoutSnapshot(() => props.value, { initial: props.initial, equal: props.equal });
	<output>{String(value === props.initial) as string}</output>
}

export function NumericSnapshot(props) @{
	const value = useLayoutSnapshot(() => props.measure(), { initial: props.initial });
	<output>{Object.is(value, -0) ? 'negative zero' : String(value) as string}</output>
}

export function Conditional(props) @{
	let value = 'off';
	if (props.visible) value = useLayoutSnapshot(() => props.value, { initial: 'initial' });
	<output>{value as string}</output>
}

export function ClickMeasurement() @{
	const [count, setCount] = useState(0);
	const ref = useRef(null);
	const value = useLayoutSnapshot(() => ref.current?.getAttribute('data-count'), {
		initial: 'initial',
	});
	<button ref={ref} data-count={count} onClick={() => setCount(count + 1)}>{value as string}</button>
}

function SuspendingMeasurement(props) @{
	const value = useLayoutSnapshot(() => props.measure(), { initial: 'initial' });
	if (props.promise) use(props.promise);
	<output>{value as string}</output>
}

export function Suspended(props) @{
	<Suspense fallback={<p>pending</p>}>
		<SuspendingMeasurement promise={props.promise} measure={props.measure} />
	</Suspense>
}

function LayoutBeforeSuspending(props) @{
	useLayoutEffect(() => { props.onLayout(); });
	use(props.promise);
	<output>{'ready'}</output>
}

export function OrdinarySuspended(props) @{
	<Suspense fallback={<p>pending</p>}>
		<LayoutBeforeSuspending promise={props.promise} onLayout={props.onLayout} />
	</Suspense>
}

export function Feedback() @{
	const value = useLayoutSnapshot(() => ({}), { initial: {} });
	<output>{String(value !== undefined) as string}</output>
}

export function FeedbackBoundary(props) @{
	@try {
		<Feedback />
	} @catch (error) {
		<section data-error={error.message}>
			@for (const value of props.values; key value) {
				<Measured value={value} />
			}
		</section>
	}
}

function ActivityMeasurement(props) @{
	const value = useLayoutSnapshot(() => props.measure(), { initial: 'initial' });
	<output>{value as string}</output>
}

export function ActivityHost(props) @{
	<Activity mode={props.mode}>
		<ActivityMeasurement measure={props.measure} />
	</Activity>
}

export function Throwing(props) @{
	const value = useLayoutSnapshot(() => props.measure(), { initial: 'initial' });
	<output>{value as string}</output>
}

export function ErrorHost(props) @{
	@try {
		<Throwing measure={props.measure} />
	} @catch (error) {
		<p>{error.message as string}</p>
	}
}

export function Tracked(props) @{
	const value = useTrackedLayoutSnapshot(() => props.measure(props.input), { initial: 'initial' });
	<output data-other={props.other}>{value as string}</output>
}

export function TrackedActivityHost(props) @{
	<Activity mode={props.mode}>
		<Tracked input={props.input} measure={props.measure} />
	</Activity>
}
`;

// Strong owns inference, so authored input lists compile outside it.
const authoredInputsSource = `
import { useTrackedLayoutSnapshot } from 'octane';

export function ExplicitInputs(props) @{
	const value = useTrackedLayoutSnapshot(() => props.measure(), { initial: 'initial' }, [props.input]);
	<output>{value as string}</output>
}

export function EveryCommit(props) @{
	const value = useTrackedLayoutSnapshot(() => props.measure(), { initial: 'initial' }, null);
	<output data-other={props.other}>{value as string}</output>
}
`;

function fixture(mode: 'client' | 'server', dev: boolean) {
	return loadCompiledFixtureSource(source, {
		id: '/packages/octane/tests/_fixtures/layout-snapshot.tsrx',
		mode,
		compileOptions: { dev, hmr: false },
	});
}

function authoredInputsFixture(dev: boolean) {
	return loadCompiledFixtureSource(authoredInputsSource, {
		id: '/packages/octane/tests/_fixtures/tracked-layout-snapshot.tsrx',
		mode: 'client',
		compileOptions: { dev, hmr: false },
	});
}

describe.each([true, false])('tracked layout snapshots (dev: %s)', (dev) => {
	it('measures again only after a commit that changes an inferred input', () => {
		const { Tracked } = fixture('client', dev);
		// An arrow, so the inferred input is the function and not the props object.
		const measured: string[] = [];
		const measure = (input: string) => (measured.push(input), input);
		const view = mount(Tracked, { input: 'a', other: 1, measure });
		try {
			expect(view.find('output').textContent).toBe('a');
			expect(measured).toEqual(['a']);
			view.update(Tracked, { input: 'a', other: 2, measure });
			expect(view.find('output').getAttribute('data-other')).toBe('2');
			expect(measured).toEqual(['a']);
			view.update(Tracked, { input: 'b', other: 2, measure });
			expect(view.find('output').textContent).toBe('b');
			expect(measured).toEqual(['a', 'b']);
		} finally {
			view.unmount();
		}
	});

	it('keeps an explicit input list exact', () => {
		const { ExplicitInputs } = authoredInputsFixture(dev);
		const view = mount(ExplicitInputs, { input: 1, measure: () => 'first' });
		try {
			expect(view.find('output').textContent).toBe('first');
			// The measurement reads `props.measure`, but only the listed input counts.
			const second = vi.fn(() => 'second');
			view.update(ExplicitInputs, { input: 1, measure: second });
			expect(view.find('output').textContent).toBe('first');
			expect(second).not.toHaveBeenCalled();
			view.update(ExplicitInputs, { input: 2, measure: second });
			expect(view.find('output').textContent).toBe('second');
		} finally {
			view.unmount();
		}
	});

	it('measures after every commit when the inputs are null', () => {
		const { EveryCommit } = authoredInputsFixture(dev);
		const measure = vi.fn(() => 'measured');
		const view = mount(EveryCommit, { other: 1, measure });
		try {
			expect(view.find('output').textContent).toBe('measured');
			const before = measure.mock.calls.length;
			view.update(EveryCommit, { other: 2, measure });
			expect(view.find('output').getAttribute('data-other')).toBe('2');
			expect(measure).toHaveBeenCalledTimes(before + 1);
		} finally {
			view.unmount();
		}
	});

	it('measures again when a hidden Activity is revealed', () => {
		const { TrackedActivityHost } = fixture('client', dev);
		const measured: string[] = [];
		const measure = (input: string) => (measured.push(input), input);
		const view = mount(TrackedActivityHost, { mode: 'visible', input: 'a', measure });
		try {
			expect(measured).toEqual(['a']);
			view.update(TrackedActivityHost, { mode: 'hidden', input: 'a', measure });
			expect(measured).toEqual(['a']);
			view.update(TrackedActivityHost, { mode: 'visible', input: 'a', measure });
			expect(measured).toEqual(['a', 'a']);
			expect(view.find('output').textContent).toBe('a');
		} finally {
			view.unmount();
		}
	});

	it('renders the initial value on the server and measures after hydration', () => {
		const server = fixture('server', dev);
		const client = fixture('client', dev);
		const measure = vi.fn((input: string) => input);
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = Server.renderToString(server.Tracked, { input: 'a', measure }).html;
		const output = container.querySelector('output')!;
		expect(output.textContent).toBe('initial');
		expect(measure).not.toHaveBeenCalled();
		const root = hydrateRoot(container, client.Tracked, { input: 'a', measure });
		try {
			flushSync(() => {});
			expect(container.querySelector('output')).toBe(output);
			expect(output.textContent).toBe('a');
		} finally {
			root.unmount();
			container.remove();
		}
	});
});

describe.each([true, false])('layout snapshots (dev: %s)', (dev) => {
	it('measures committed DOM and updates after later commits', () => {
		const { Measured } = fixture('client', dev);
		const view = mount(Measured, { value: 'first' });
		try {
			expect(view.find('output').textContent).toBe('first');
			view.update(Measured, { value: 'second' });
			expect(view.find('output').textContent).toBe('second');
		} finally {
			view.unmount();
		}
	});

	it('supports omitted options, custom equality, and function-valued snapshots', () => {
		const { WithoutOptions, Structured, FunctionValue } = fixture('client', dev);
		const plain = mount(WithoutOptions, { value: 'one' });
		const structured = mount(Structured, { value: 'one' });
		const result = () => 'opaque';
		const functionValue = mount(FunctionValue, { value: result });
		try {
			expect(plain.find('output').textContent).toBe('one');
			expect(structured.find('output').textContent).toBe('one');
			expect(functionValue.find('output').textContent).toBe('true');
			plain.update(WithoutOptions, { value: 'two' });
			structured.update(Structured, { value: 'two' });
			expect(plain.find('output').textContent).toBe('two');
			expect(structured.find('output').textContent).toBe('two');
		} finally {
			plain.unmount();
			structured.unmount();
			functionValue.unmount();
		}
	});

	it('preserves a function initial value on the server and lets custom equality publish the same identity', () => {
		const server = fixture('server', dev);
		const client = fixture('client', dev);
		const value = vi.fn(() => 'opaque');
		let comparisons = 0;
		const equal = () => ++comparisons > 1;
		const props = { initial: value, value, equal };
		expect(Server.renderToString(server.FunctionInitial, props).html).toContain('>true</output>');
		expect(comparisons).toBe(0);
		expect(value).not.toHaveBeenCalled();
		const view = mount(client.FunctionInitial, props);
		try {
			expect(view.find('output').textContent).toBe('true');
			expect(comparisons).toBeGreaterThanOrEqual(2);
			expect(value).not.toHaveBeenCalled();
		} finally {
			view.unmount();
		}
	});

	it('uses Object.is semantics for NaN and signed zero', () => {
		const { NumericSnapshot } = fixture('client', dev);
		const measureNaN = vi.fn(() => NaN);
		const nan = mount(NumericSnapshot, { initial: NaN, measure: measureNaN });
		const zero = mount(NumericSnapshot, { initial: 0, measure: () => -0 });
		try {
			expect(nan.find('output').textContent).toBe('NaN');
			expect(measureNaN).toHaveBeenCalledTimes(1);
			expect(zero.find('output').textContent).toBe('negative zero');
		} finally {
			nan.unmount();
			zero.unmount();
		}
	});

	it('uses the initial value for SSR and adopts the DOM before measuring on hydration', () => {
		const server = fixture('server', dev);
		const client = fixture('client', dev);
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = Server.renderToString(server.Measured, { value: 'client' }).html;
		const output = container.querySelector('output')!;
		expect(output.textContent).toBe('initial');
		const root = hydrateRoot(container, client.Measured, { value: 'client' });
		try {
			flushSync(() => {});
			expect(container.querySelector('output')).toBe(output);
			expect(output.textContent).toBe('client');
		} finally {
			root.unmount();
			container.remove();
		}
	});

	it('publishes a committed measurement while another async Action is pending', async () => {
		const { ClickMeasurement } = fixture('client', dev);
		const view = mount(ClickMeasurement);
		let finish!: () => void;
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		try {
			startTransition(async () => pending);
			(view.find('button') as HTMLButtonElement).click();
			for (let index = 0; index < 10; index++) await Promise.resolve();
			expect(view.find('button').getAttribute('data-count')).toBe('1');
			expect(view.find('button').textContent).toBe('1');
		} finally {
			finish();
			for (let index = 0; index < 10; index++) await Promise.resolve();
			view.unmount();
		}
	});

	it('does not measure work that suspends before commit', () => {
		const { Suspended } = fixture('client', dev);
		let measured = false;
		const view = mount(Suspended, {
			promise: new Promise(() => {}),
			measure: () => {
				measured = true;
				return 'ready';
			},
		});
		try {
			expect(view.find('p').textContent).toBe('pending');
			expect(measured).toBe(false);
		} finally {
			view.unmount();
		}
	});

	it('publishes a snapshot on a suspense resume without another update', async () => {
		const { Suspended } = fixture('client', dev);
		let resolve!: (value: string) => void;
		const promise = new Promise<string>((done) => {
			resolve = done;
		});
		let count = 0;
		const view = mount(Suspended, {
			promise,
			measure: () => {
				count++;
				return 'ready';
			},
		});
		try {
			expect(view.find('p').textContent).toBe('pending');
			resolve('ok');
			// Retry-only reveals may be throttled after a fallback commits; wait for
			// the actual committed layout callback, not the hidden speculative DOM.
			await vi.waitFor(
				() => {
					expect(count).toBeGreaterThan(0);
					expect(view.find('output').textContent).toBe('ready');
				},
				{ timeout: 2000, interval: 10 },
			);
		} finally {
			view.unmount();
		}
	});

	it('connects an ordinary layout effect before a suspended use on accepted reveal', async () => {
		const { OrdinarySuspended } = fixture('client', dev);
		let resolve!: (value: string) => void;
		const promise = new Promise<string>((done) => {
			resolve = done;
		});
		let layouts = 0;
		const view = mount(OrdinarySuspended, {
			promise,
			onLayout: () => {
				layouts++;
			},
		});
		try {
			expect(view.find('p').textContent).toBe('pending');
			expect(layouts).toBe(0);
			resolve('ok');
			await vi.waitFor(() => expect(layouts).toBe(1), { timeout: 2000, interval: 10 });
		} finally {
			view.unmount();
		}
	});

	it('does not publish a callback from a suspended update superseded by a newer commit', async () => {
		const { Suspended } = fixture('client', dev);
		let resolve!: (value: string) => void;
		const promise = new Promise<string>((done) => {
			resolve = done;
		});
		const measured: string[] = [];
		const measure = (value: string) => () => {
			measured.push(value);
			return value;
		};
		const view = mount(Suspended, { promise: null, measure: measure('first') });
		try {
			expect(view.find('output').textContent).toBe('first');
			view.update(Suspended, { promise, measure: measure('abandoned') });
			expect(view.find('p').textContent).toBe('pending');
			view.update(Suspended, { promise: null, measure: measure('latest') });
			expect(view.find('output').textContent).toBe('latest');
			resolve('ok');
			await new Promise((done) => setTimeout(done, 350));
			expect(view.find('output').textContent).toBe('latest');
			expect(measured).not.toContain('abandoned');
		} finally {
			view.unmount();
		}
	});

	it('reconnects the same snapshot call after it is conditionally skipped', () => {
		const { Conditional } = fixture('client', dev);
		const view = mount(Conditional, { visible: true, value: 'first' });
		try {
			expect(view.find('output').textContent).toBe('first');
			view.update(Conditional, { visible: false, value: 'hidden' });
			expect(view.find('output').textContent).toBe('off');
			view.update(Conditional, { visible: true, value: 'second' });
			expect(view.find('output').textContent).toBe('second');
		} finally {
			view.unmount();
		}
	});

	it('does not measure on the server or while Activity is hidden', () => {
		const server = fixture('server', dev);
		const client = fixture('client', dev);
		let measurements = 0;
		const measure = () => {
			measurements++;
			return 'measured';
		};
		const html = Server.renderToString(server.Throwing, { measure }).html;
		expect(html).toContain('initial');
		expect(measurements).toBe(0);
		const view = mount(client.ActivityHost, { mode: 'hidden', measure });
		try {
			expect(measurements).toBe(0);
			view.update(client.ActivityHost, { mode: 'visible', measure });
			expect(view.find('output').textContent).toBe('measured');
			expect(measurements).toBeGreaterThan(0);
		} finally {
			view.unmount();
		}
	});

	it('surfaces errors thrown while measuring', () => {
		const { ErrorHost } = fixture('client', dev);
		const view = mount(ErrorHost, {
			measure: () => {
				throw new Error('measurement failed');
			},
		});
		try {
			flushSync(() => {});
			expect(view.find('p').textContent).toBe('measurement failed');
		} finally {
			view.unmount();
		}
	});

	it('allows a depth error fallback to measure many siblings in one pass', async () => {
		const { FeedbackBoundary } = fixture('client', dev);
		const container = document.createElement('div');
		const root = createRoot(container);
		const values = Array.from({ length: 60 }, (_, i) => String(i));
		try {
			await act(() => root.render(FeedbackBoundary, { values }));
			expect(container.querySelector('section')?.getAttribute('data-error')).toMatch(
				/useLayoutSnapshot.*did not converge/,
			);
			expect(Array.from(container.querySelectorAll('output'), (el) => el.textContent)).toEqual(
				values,
			);
		} finally {
			root.unmount();
		}
	});

	it('bounds a measurement that cannot converge', async () => {
		const { Feedback } = fixture('client', dev);
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await expect(act(() => root.render(Feedback))).rejects.toThrow(
				dev
					? /useLayoutSnapshot in Feedback \(layout-snapshot\.tsrx:\d+:\d+\) did not converge/
					: /useLayoutSnapshot in Feedback did not converge/,
			);
		} finally {
			root.unmount();
			container.remove();
		}
	});
});

it('reports a non-converging async commit in production instead of stranding work', async () => {
	const { Feedback } = fixture('client', false);
	const container = document.createElement('div');
	document.body.appendChild(container);
	const root = createRoot(container);
	const originalQueue = globalThis.queueMicrotask;
	const errors: unknown[] = [];
	vi.stubEnv('NODE_ENV', 'production');
	const scheduled = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
		originalQueue(() => {
			try {
				callback();
			} catch (error) {
				errors.push(error);
			}
		});
	});
	try {
		root.render(Feedback);
		for (let index = 0; index < 20; index++) await Promise.resolve();
		expect(errors).toHaveLength(1);
		expect(String(errors[0])).toContain('Minified Octane error #1');
	} finally {
		root.unmount();
		container.remove();
		scheduled.mockRestore();
		vi.unstubAllEnvs();
	}
});

it.each(['commit', 'frame'] as const)(
	'settles %s-timed layout snapshots before a deferred ViewTransition update finishes',
	async (timing) => {
		setLayoutSnapshotTiming(timing);
		const { App } = loadCompiledFixtureSource(
			`import { ViewTransition, useLayoutEffect, useLayoutSnapshot, useState } from 'octane';
function Writer(props) @{
	const [value, setValue] = useState('before');
	useLayoutEffect(() => { setValue(props.value); }, [props.value]);
	<span data-written={value} />
}
function Reader(props) @{
	const value = useLayoutSnapshot(props.measure, { initial: 'before' });
	<output data-stage={props.stage}>{value as string}</output>
}
export function App(props) @{
	<ViewTransition name="layout-snapshot">
		<section>
			<Writer value={props.value} />
			<Reader stage={props.value} measure={props.measure} />
			<img src={props.value + '.png'} />
		</section>
	</ViewTransition>
}`,
			{
				id: '/packages/octane/tests/_fixtures/layout-snapshot-transition.tsrx',
				mode: 'client',
				compileOptions: { dev: false, hmr: false },
			},
		);
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		const mocks = installViewTransitionMocks();
		const incompleteImage = vi
			.spyOn(HTMLImageElement.prototype, 'complete', 'get')
			.mockReturnValue(false);
		const measure = () => container.querySelector('[data-written]')!.getAttribute('data-written');
		const startViewTransition = document.startViewTransition.bind(document);
		const started = Promise.withResolvers<ViewTransition>();
		let captured: string | null | undefined;
		const capture = vi.spyOn(document, 'startViewTransition').mockImplementation((options) => {
			const transition = startViewTransition(options);
			// The mock's finished promise resolves when the browser's update callback returns.
			void transition.finished.then(() => {
				captured = container.querySelector('output')?.textContent;
			});
			started.resolve(transition);
			return transition;
		});
		try {
			flushSync(() => root.render(App, { value: 'before', measure }));
			startTransition(() => root.render(App, { value: 'after', measure }));
			const transition = await started.promise;
			const image = container.querySelector('img')!;
			expect(image.getAttribute('src')).toBe('after.png');
			expect(captured).toBeUndefined();
			image.dispatchEvent(new Event('load'));
			await transition.finished;
			expect(captured).toBe('after');
		} finally {
			container.querySelector('img')?.dispatchEvent(new Event('load'));
			root.unmount();
			container.remove();
			capture.mockRestore();
			incompleteImage.mockRestore();
			mocks.restore();
			setLayoutSnapshotTiming('commit');
		}
	},
);

// Outside Strong mode: these fixtures deliberately loop through layout effects.
const loopSource = `
import { useLayoutEffect, useLayoutSnapshot, useRef, useState } from 'octane';

export function CommitsBeforeReporting(props) @{
	const value = useLayoutSnapshot(() => props.next(), { initial: 0 });
	useLayoutEffect(() => {
		props.onLayout(value);
	}, null);
	<output>{String(value) as string}</output>
}

export function LayoutEffectLoop() @{
	const [tick, setTick] = useState(0);
	const ref = useRef(null);
	const value = useLayoutSnapshot(() => ref.current?.getAttribute('data-tick'), {
		initial: '',
	});
	useLayoutEffect(() => {
		if (value === String(tick)) setTick((current) => current + 1);
	}, null);
	<output ref={ref} data-tick={tick}>{value as string}</output>
}
`;

describe.each([true, false])('non-converging layout snapshots (dev: %s)', (dev) => {
	const loops = () =>
		loadCompiledFixtureSource(loopSource, {
			id: '/packages/octane/tests/_fixtures/layout-snapshot-loops.tsrx',
			mode: 'client',
			compileOptions: { dev, hmr: false },
		});

	it('finishes the commit before reporting the depth error', async () => {
		const { CommitsBeforeReporting } = loops();
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		let measurements = 0;
		const committed: number[] = [];
		try {
			await expect(
				act(() =>
					root.render(CommitsBeforeReporting, {
						next: () => ++measurements,
						onLayout: (value: number) => committed.push(value),
					}),
				),
			).rejects.toThrow(/useLayoutSnapshot in CommitsBeforeReporting.* did not converge/);
			// Every commit that measured also ran the layout effect declared after the
			// hook, including the last one: the limit stops the next render instead.
			expect(measurements).toBeGreaterThan(1);
			expect(committed).toHaveLength(measurements);
		} finally {
			root.unmount();
			container.remove();
		}
	});

	it('does not blame a snapshot that settles between passes of another loop', async () => {
		const { LayoutEffectLoop } = loops();
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		let error: unknown;
		try {
			await act(() => root.render(LayoutEffectLoop));
		} catch (caught) {
			error = caught;
		} finally {
			root.unmount();
			container.remove();
		}
		expect(String(error)).toMatch(/Maximum update depth exceeded/);
		expect(String(error)).not.toContain('useLayoutSnapshot');
	});
});

describe('layout snapshot hook call paths', () => {
	it('retains the first initial value during a server render retry', () => {
		const { App } = loadCompiledFixtureSource(
			`import { useLayoutSnapshot, useState } from 'octane';
export function App() @{
  const [count, setCount] = useState(0);
  const value = useLayoutSnapshot(() => 'never measured', { initial: String(count) });
  if (count === 0) setCount(1);
  <output>{value as string}</output>
}`,
			{ id: '/src/layout-snapshot-retry.tsrx', mode: 'server', compileOptions: { hmr: false } },
		);
		expect(Server.renderToString(App).html).toContain('>0</output>');
	});

	it.each([false, true])(
		'supports plain TypeScript hooks with inline memo %s',
		(inlineHookMemo) => {
			const { App } = loadPlainHookFixtureSource(
				`import { createElement, useLayoutSnapshot } from 'octane';
function useValue(value) { return useLayoutSnapshot(() => value); }
export function App(props) {
  const first = useValue(props.first);
  const second = useValue(props.second);
  return createElement('output', null, String(first) + ':' + String(second));
}`,
				{ id: '/src/layout-snapshot.ts', inlineHookMemo },
			);
			const view = mount(App, { first: 'one', second: 'two' });
			try {
				expect(view.find('output').textContent).toBe('one:two');
				view.update(App, { first: 'three', second: 'four' });
				expect(view.find('output').textContent).toBe('three:four');
			} finally {
				view.unmount();
			}
		},
	);

	it.each([false, true])('supports spread arguments with dev=%s', (dev) => {
		const { App } = loadCompiledFixtureSource(
			`import { useLayoutSnapshot } from 'octane';
export function App(props) @{
  const args = [() => props.value] as const;
  const value = useLayoutSnapshot(...args);
  <output>{String(value) as string}</output>
}`,
			{
				id: '/src/layout-snapshot-spread.tsrx',
				mode: 'client',
				compileOptions: { dev, hmr: false },
			},
		);
		const view = mount(App, { value: 'ready' });
		try {
			expect(view.find('output').textContent).toBe('ready');
		} finally {
			view.unmount();
		}
	});
});
