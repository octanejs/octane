import { describe, expect, it } from 'vitest';
import { startTransition, use, useState } from 'octane';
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
});
