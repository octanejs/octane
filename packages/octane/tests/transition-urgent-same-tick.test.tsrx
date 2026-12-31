import { describe, expect, it } from 'vitest';
import {
	createPortal,
	flushSync,
	startTransition,
	use,
	useFormStatus,
	useLayoutEffect,
	useState,
	useTransition,
} from 'octane';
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

type WaitingControls = {
	setText?: (value: string | Promise<string> | Error) => void;
	setFailed?: (failed: boolean) => void;
	setCount?: (count: number) => void;
	start?: (update: () => void) => void;
};
type WaitingProps = { controls: WaitingControls; target?: Element; before?: WaitingControls };

function WaitingText(props: WaitingProps) @{
	const [text, setText] = useState('old' as string | Promise<string> | Error);
	const [failed, setFailed] = useState(false);
	props.controls.setText = setText;
	props.controls.setFailed = setFailed;
	if (failed) throw new Error('failed');
	if (text instanceof Error) throw text;
	<p class="text">{(typeof text === 'string' ? text : use(text)) as string}</p>
}

function InPending(props: WaitingProps) @{
	@try {
		<WaitingText controls={props.controls} />
	} @pending {
		<p class="fallback">{'loading'}</p>
	}
}

function InCatch(props: WaitingProps) @{
	@try {
		<WaitingText controls={props.controls} />
	} @pending {
		<p class="fallback">{'loading'}</p>
	} @catch (error: any) {
		<p class="caught">{error.message as string}</p>
	}
}

// The inner boundary has no `@pending`, so the outer one takes the promise.
function InOuterPending(props: WaitingProps) @{
	@try {
		<section>
			@try {
				<WaitingText controls={props.controls} />
			} @catch (error: any) {
				<p class="caught">{error.message as string}</p>
			}
		</section>
	} @pending {
		<p class="fallback">{'loading'}</p>
	}
}

function InPortal(props: WaitingProps) @{
	@try {
		<section>{createPortal(<WaitingText controls={props.controls} />, props.target!)}</section>
	} @pending {
		<p class="fallback">{'loading'}</p>
	}
}

function WithoutBoundary(props: WaitingProps) @{
	<main>
		<WaitingText controls={props.controls} />
	</main>
}

function InPendingAfterText(props: WaitingProps) @{
	@try {
		<section>
			<WaitingText controls={props.before!} />
			<InCatch controls={props.controls} />
		</section>
	} @pending {
		<p class="fallback">{'loading'}</p>
	}
}

/** Counts, and its layout effect replaces the text. */
function Counter(props: WaitingProps) @{
	const [count, setCount] = useState(0);
	props.controls.setCount = setCount;
	useLayoutEffect(() => {
		if (count > 0) props.controls.setText!('ready');
	}, [count]);
	<p class="count">{String(count)}</p>
}

function InPendingWithCounter(props: WaitingProps) @{
	<main>
		<InPending controls={props.controls} />
		<Counter controls={props.controls} />
	</main>
}

function Busy(props: WaitingProps) @{
	const [isPending, start] = useTransition();
	props.controls.start = start;
	<main>
		<p class="busy">{String(isPending)}</p>
		<InPending controls={props.controls} />
	</main>
}

function FormStatus() @{
	<p class="status">{(useFormStatus().pending ? 'sending' : 'ready') as string}</p>
}

function InForm(props: WaitingProps) @{
	<main>
		<form
			onSubmit={(event: any) => {
				event.preventDefault();
				startTransition(() => props.controls.setText!('sent'));
			}}
		>
			<FormStatus />
		</form>
		<InPending controls={props.controls} />
	</main>
}

function deferredText() {
	let resolve!: (value: string) => void;
	const promise = new Promise<string>((done) => (resolve = done));
	return { promise, resolve };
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

	describe('a flushSync whose update waits, before a transition of the same component', () => {
		describe.each([
			['a @try', InPending],
			['a @try with a @catch', InCatch],
			['a @try further up', InOuterPending],
			['a portal in a @try', InPortal],
		] as const)('in %s', (_, Page) => {
			it.each([
				[
					'started in it',
					(controls: WaitingControls, data: Promise<string>) => {
						flushSync(() => {
							controls.setText!(data);
							startTransition(() => controls.setText!(new Error('replaced')));
						});
						flushSync(() => controls.setText!(data));
					},
				],
				[
					'started before it',
					(controls: WaitingControls, data: Promise<string>) => {
						startTransition(() => controls.setFailed!(true));
						flushSync(() => controls.setText!(data));
						flushSync(() => controls.setFailed!(false));
					},
				],
			] as const)(
				'lets the next flushSync replace a transition that would fail, %s',
				async (_, run) => {
					const controls: WaitingControls = {};
					const target = document.createElement('div');
					const root = mount(Page, { controls, target });
					try {
						const { promise, resolve } = deferredText();
						await act(() => run(controls, promise));
						await act(() => resolve('new'));
						expect(
							(root.container.querySelector('.text') ?? target.querySelector('.text'))!.textContent,
						).toBe('new');
						expect(root.findAll('.caught')).toHaveLength(0);
					} finally {
						root.unmount();
					}
				},
			);
		});

		it('shows the error of the transition in a task of its own', async () => {
			const controls: WaitingControls = {};
			const root = mount(InCatch, { controls });
			try {
				await act(() => {
					flushSync(() => {
						controls.setText!(new Promise(() => {}));
						startTransition(() => controls.setText!(new Error('failed')));
					});
					expect(root.findAll('.fallback')).toHaveLength(1);
					expect(root.findAll('.caught')).toHaveLength(0);
				});
				expect(root.find('.caught').textContent).toBe('failed');
			} finally {
				root.unmount();
			}
		});

		it('leaves a later transition behind the fallback to its task', async () => {
			const controls: WaitingControls = {};
			const root = mount(InPending, { controls });
			try {
				await act(() => {
					flushSync(() => controls.setText!(new Promise(() => {})));
					flushSync(() => startTransition(() => controls.setText!('new')));
					expect(root.findAll('.fallback')).toHaveLength(1);
				});
				expect(root.findAll('.fallback')).toHaveLength(0);
				expect(root.find('.text').textContent).toBe('new');
			} finally {
				root.unmount();
			}
		});

		it('keeps isPending until the transition shows', async () => {
			const controls: WaitingControls = {};
			const root = mount(Busy, { controls });
			try {
				await act(async () => {
					controls.start!(() => controls.setText!('new'));
					await null;
					expect(root.find('.busy').textContent).toBe('true');
					flushSync(() => controls.setText!(new Promise(() => {})));
					expect(root.findAll('.fallback')).toHaveLength(1);
					expect(root.find('.busy').textContent).toBe('true');
				});
				expect(root.find('.busy').textContent).toBe('false');
			} finally {
				root.unmount();
			}
		});

		it('keeps isPending of a transition without changes until a later one shows', async () => {
			const controls: WaitingControls = {};
			const root = mount(Busy, { controls });
			try {
				await act(() => {
					const waiting = new Promise<string>(() => {});
					flushSync(() => {
						controls.setText!(waiting);
						controls.start!(() => controls.setText!(waiting));
					});
					flushSync(() => startTransition(() => controls.setText!('new')));
					expect(root.findAll('.fallback')).toHaveLength(1);
					expect(root.find('.busy').textContent).toBe('true');
				});
				expect(root.find('.text').textContent).toBe('new');
				expect(root.find('.busy').textContent).toBe('false');
			} finally {
				root.unmount();
			}
		});

		it('keeps the form status until the transition shows', async () => {
			const controls: WaitingControls = {};
			const root = mount(InForm, { controls });
			try {
				await act(async () => {
					root
						.find('form')
						.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
					await null;
					flushSync(() => controls.setText!(new Promise(() => {})));
					expect(root.findAll('.fallback')).toHaveLength(1);
					expect(root.find('.status').textContent).toBe('sending');
				});
				expect(root.find('.status').textContent).toBe('ready');
			} finally {
				root.unmount();
			}
		});

		it('shows an update of its layout effects before it returns', async () => {
			const controls: WaitingControls = {};
			const root = mount(InPendingWithCounter, { controls });
			try {
				await act(() => {
					flushSync(() => {
						controls.setText!(new Promise(() => {}));
						controls.setCount!(1);
						startTransition(() => controls.setText!('new'));
					});
					expect(root.find('.count').textContent).toBe('1');
					expect(root.findAll('.fallback')).toHaveLength(0);
					expect(root.find('.text').textContent).toBe('ready');
				});
				expect(root.find('.text').textContent).toBe('ready');
			} finally {
				root.unmount();
			}
		});

		it('keeps the error of the transition when the next flushSync suspends before it', async () => {
			const controls: WaitingControls = {};
			const before: WaitingControls = {};
			const root = mount(InPendingAfterText, { controls, before });
			try {
				const { promise, resolve } = deferredText();
				await act(() => {
					flushSync(() => {
						controls.setText!(promise);
						startTransition(() => controls.setText!(new Error('failed')));
					});
					flushSync(() => before.setText!(promise));
				});
				await act(() => resolve('new'));
				expect(root.find('.text').textContent).toBe('new');
				expect(root.find('.caught').textContent).toBe('failed');
			} finally {
				root.unmount();
			}
		});

		it.each([
			['a transition', (update: () => void) => startTransition(update)],
			[
				'a transition in a flushSync',
				(update: () => void) => flushSync(() => startTransition(update)),
			],
		] as const)(
			'keeps the page without a boundary when %s replaces it a task later',
			async (_, run) => {
				const controls: WaitingControls = {};
				const root = mount(WithoutBoundary, { controls });
				try {
					await act(async () => {
						flushSync(() => {
							controls.setText!(new Promise(() => {}));
							startTransition(() => controls.setText!(new Error('failed')));
						});
						await new Promise((done) => setTimeout(done, 5));
						run(() => controls.setText!('new'));
					});
					expect(root.find('.text').textContent).toBe('new');
				} finally {
					root.unmount();
				}
			},
		);
	});
});
