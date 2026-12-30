import { describe, expect, it } from 'vitest';
import { flushSync, startTransition, use, useState } from 'octane';
import { createScope, query$, type SignalHandle, type WritableSignal } from 'octane/signals';
import { act, mount } from './_helpers';

// #3221: an urgent update scheduled in the same tick as a transition update
// that suspends renders first without the transition's update. The transition
// then suspends inside an already-revealed boundary and holds the committed
// content, as React does.

const ready = (value: string) =>
	({ status: 'fulfilled', value, then() {} }) as unknown as Promise<string>;

type HookControls = {
	setUrgent?: (value: number) => void;
	setData?: (value: Promise<string>) => void;
};

function HookLeaf(props: { data: Promise<string> }) @{
	<p class="leaf">{use(props.data) as string}</p>
}

function HookApp(props: { initial: Promise<string>; controls: HookControls }) @{
	const [urgent, setUrgent] = useState(0);
	const [data, setData] = useState(props.initial);
	props.controls.setUrgent = setUrgent;
	props.controls.setData = setData;
	<div class="app" data-urgent={String(urgent)}>
		@try {
			<HookLeaf data={data} />
		} @pending {
			<p class="fallback">{'fallback'}</p>
		}
	</div>
}

function SignalOwnerApp(props: {
	urgent$: WritableSignal<number>;
	initial: Promise<string>;
	controls: HookControls;
}) @{
	const [data, setData] = useState(props.initial);
	props.controls.setData = setData;
	<div class="app" data-urgent={String(props.urgent$.get())}>
		@try {
			<HookLeaf data={data} />
		} @pending {
			<p class="fallback">{'fallback'}</p>
		}
	</div>
}

function SignalLeaf(props: { value$: SignalHandle<string> }) @{
	<p class="leaf">{props.value$.get() as string}</p>
}

function SignalApp(props: {
	urgent$: WritableSignal<number>;
	selected$: WritableSignal<string>;
	load: (key: string) => string | Promise<string>;
}) @{
	const value$ = query$(() => props.selected$.get(), props.load);
	<div class="app" data-urgent={String(props.urgent$.get())}>
		@try {
			<SignalLeaf value$={value$} />
		} @pending {
			<p class="fallback">{'fallback'}</p>
		}
	</div>
}

// The transition's state lives in an ancestor, and the urgent update in the
// layout below it that owns the boundary: a router writes its location in a
// transition and its navigation state urgently.
function OuterLayout(props: { data: Promise<string>; controls: HookControls }) @{
	const [urgent, setUrgent] = useState(0);
	props.controls.setUrgent = setUrgent;
	<div class="app" data-urgent={String(urgent)}>
		@try {
			<HookLeaf data={props.data} />
		} @pending {
			<p class="fallback">{'fallback'}</p>
		}
	</div>
}

function OuterHookApp(props: { initial: Promise<string>; controls: HookControls }) @{
	const [data, setData] = useState(props.initial);
	props.controls.setData = setData;
	<OuterLayout data={data} controls={props.controls} />
}

function KeyedLeaf(props: { k: string; load: (key: string) => string | Promise<string> }) @{
	const value$ = query$(() => props.k, props.load);
	<p class="leaf">{value$.get() as string}</p>
}

function OuterSignalLayout(props: {
	urgent$: WritableSignal<number>;
	k: string;
	load: (key: string) => string | Promise<string>;
}) @{
	<div class="app" data-urgent={String(props.urgent$.get())}>
		@try {
			<KeyedLeaf k={props.k} load={props.load} />
		} @pending {
			<p class="fallback">{'fallback'}</p>
		}
	</div>
}

function OuterSignalApp(props: {
	urgent$: WritableSignal<number>;
	selected$: WritableSignal<string>;
	load: (key: string) => string | Promise<string>;
}) @{
	<OuterSignalLayout urgent$={props.urgent$} k={props.selected$.get()} load={props.load} />
}

type SuspendingControls = {
	setText?: (value: string | Promise<string>) => void;
	setCount?: (update: (count: number) => number) => void;
};

function SuspendingText(props: { controls: SuspendingControls }) @{
	const [text, setText] = useState<string | Promise<string>>('old');
	props.controls.setText = setText;
	<p class="text">{(typeof text === 'string' ? text : use(text)) as string}</p>
}

function SuspendingApp(props: { controls: SuspendingControls }) @{
	const [count, setCount] = useState(5);
	props.controls.setCount = setCount;
	<div class="app" data-count={String(count)}>
		<SuspendingText controls={props.controls} />
	</div>
}

function SuspendingAppInBoundary(props: { controls: SuspendingControls }) @{
	@try {
		<SuspendingApp controls={props.controls} />
	} @pending {
		<p class="fallback">{'fallback'}</p>
	}
}

const actModes = [
	['sync act', (fn: () => void) => act(fn)],
	['async act', (fn: () => void) => act(async () => fn())],
	// flushSync queues both priorities in call order, the transition's owner first.
	['flushSync', async (fn: () => void) => act(() => flushSync(fn))],
] as const;

describe('an urgent update in the same tick as a suspending transition', () => {
	it.each(['before', 'after'] as const)(
		'holds the committed content for hook state (urgent %s)',
		async (order) => {
			const controls: HookControls = {};
			const root = mount(HookApp, { initial: ready('one'), controls });
			try {
				const leaf = root.find('.leaf') as HTMLElement;
				expect(leaf.textContent).toBe('one');
				await act(() => {
					if (order === 'before') controls.setUrgent!(1);
					startTransition(() => controls.setData!(new Promise<string>(() => {})));
					if (order === 'after') controls.setUrgent!(1);
				});
				expect(root.find('.app').getAttribute('data-urgent')).toBe('1');
				expect(root.find('.leaf')).toBe(leaf);
				expect(leaf.style.display).toBe('');
				expect(leaf.textContent).toBe('one');
				expect(root.findAll('.fallback')).toHaveLength(0);
				await act(() => startTransition(() => controls.setData!(ready('two'))));
				expect(root.find('.leaf')).toBe(leaf);
				expect(leaf.textContent).toBe('two');
				expect(root.findAll('.fallback')).toHaveLength(0);
			} finally {
				root.unmount();
			}
		},
	);

	it.each(['before', 'after'] as const)(
		'holds the committed content for an urgent signal read by the boundary owner (urgent %s)',
		async (order) => {
			const scope = createScope({ scopeKey: `urgent-signal-owner-${order}` });
			const urgent$ = scope.signal$('urgent', 0);
			const controls: HookControls = {};
			const root = mount(SignalOwnerApp, { urgent$, initial: ready('one'), controls });
			try {
				const leaf = root.find('.leaf') as HTMLElement;
				await act(() => {
					if (order === 'before') urgent$.set(1);
					startTransition(() => controls.setData!(new Promise<string>(() => {})));
					if (order === 'after') urgent$.set(1);
				});
				expect(root.find('.app').getAttribute('data-urgent')).toBe('1');
				expect(root.find('.leaf')).toBe(leaf);
				expect(leaf.style.display).toBe('');
				expect(root.findAll('.fallback')).toHaveLength(0);
			} finally {
				root.unmount();
				scope.dispose();
			}
		},
	);

	it.each(['before', 'after'] as const)(
		'holds the committed content for a transition signal write (urgent %s)',
		async (order) => {
			const scope = createScope({ scopeKey: `urgent-same-tick-${order}` });
			const urgent$ = scope.signal$('urgent', 0);
			const selected$ = scope.signal$('selected', 'A');
			const load = (key: string) => (key === 'A' ? 'one' : new Promise<string>(() => {}));
			const root = mount(SignalApp, { urgent$, selected$, load });
			try {
				await act(() => {});
				const leaf = root.find('.leaf') as HTMLElement;
				expect(leaf.textContent).toBe('one');
				await act(() => {
					if (order === 'before') urgent$.set(1);
					startTransition(() => selected$.set('B'));
					if (order === 'after') urgent$.set(1);
				});
				expect(root.find('.app').getAttribute('data-urgent')).toBe('1');
				expect(root.find('.leaf')).toBe(leaf);
				expect(leaf.style.display).toBe('');
				expect(leaf.textContent).toBe('one');
				expect(root.findAll('.fallback')).toHaveLength(0);
			} finally {
				root.unmount();
				scope.dispose();
			}
		},
	);

	describe.each(actModes)('below the component that owns the transition (%s)', (_, run) => {
		it('holds the committed content for hook state', async () => {
			const controls: HookControls = {};
			const root = mount(OuterHookApp, { initial: ready('one'), controls });
			try {
				const leaf = root.find('.leaf') as HTMLElement;
				await run(() => {
					startTransition(() => controls.setData!(new Promise<string>(() => {})));
					controls.setUrgent!(1);
				});
				expect(root.find('.app').getAttribute('data-urgent')).toBe('1');
				expect(root.find('.leaf')).toBe(leaf);
				expect(leaf.style.display).toBe('');
				expect(root.findAll('.fallback')).toHaveLength(0);
			} finally {
				root.unmount();
			}
		});

		it('holds the committed content for signals', async () => {
			const scope = createScope({ scopeKey: `urgent-below-transition-${_}` });
			const urgent$ = scope.signal$('urgent', 0);
			const selected$ = scope.signal$('selected', 'A');
			const load = (key: string) => (key === 'A' ? 'one' : new Promise<string>(() => {}));
			const root = mount(OuterSignalApp, { urgent$, selected$, load });
			try {
				await act(() => {});
				const leaf = root.find('.leaf') as HTMLElement;
				expect(leaf.textContent).toBe('one');
				await run(() => {
					startTransition(() => selected$.set('B'));
					urgent$.set(1);
				});
				expect(root.find('.app').getAttribute('data-urgent')).toBe('1');
				expect(root.find('.leaf')).toBe(leaf);
				expect(leaf.style.display).toBe('');
				expect(root.findAll('.fallback')).toHaveLength(0);
			} finally {
				root.unmount();
				scope.dispose();
			}
		});
	});

	it.each([
		// Without a boundary, the root keeps the committed screen while it waits.
		['its data arrives', SuspendingApp, 'one', 0],
		['an update replaces its data', SuspendingApp, 'two', 0],
		['its data arrives, in a boundary', SuspendingAppInBoundary, 'one', 1],
		['an update replaces its data, in a boundary', SuspendingAppInBoundary, 'two', 1],
	] as const)(
		'keeps updating a component whose urgent update suspended, once %s',
		async (_, App, text, fallbacks) => {
			const controls: SuspendingControls = {};
			const root = mount(App, { controls });
			try {
				let arrive!: (value: string) => void;
				const data = new Promise<string>((resolve) => (arrive = resolve));
				await act(() => {
					startTransition(() => controls.setCount!((count) => count + 1));
					flushSync(() => {
						controls.setText!(data);
						controls.setCount!((count) => count * 2);
					});
				});
				expect(root.findAll('.fallback')).toHaveLength(fallbacks);

				await act(() => (text === 'one' ? arrive(text) : controls.setText!(text)));
				expect(root.find('.text').textContent).toBe(text);
				expect(root.findAll('.fallback')).toHaveLength(0);

				// Every update applies once and in call order: ((5 + 1) * 2) + 100.
				await act(() => controls.setCount!((count) => count + 100));
				expect(root.find('.app').getAttribute('data-count')).toBe('112');
			} finally {
				root.unmount();
			}
		},
	);
});
