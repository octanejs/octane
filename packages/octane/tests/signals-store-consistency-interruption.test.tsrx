// Behavioral ports of https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-reconciler/src/__tests__/ReactUseStoreConsistency-test.js
// Octane doesn't recycle transition lanes. Use a pending resource to interrupt the render.
import { expect, it, onTestFinished } from 'vitest';
import {
	flushSync,
	startTransition,
	Suspense,
	use,
	useEffect,
	useLayoutEffect,
	useState,
	useTransition,
} from 'octane';
import { createScope } from 'octane/signals';
import { createStore } from 'octane/signals/client';
import { act, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';

// Per ReactUseStoreConsistency-test.js:1614,1650,1687,1727.
// OCTANE DIVERGENCE: suspending in render holds all writes in one transition.
// The peer starts its own transition; Octane has no separate host resource commit fence.
it.each(['independent', 'passive'])('rechecks a waiting root on %s writes', async (mode) => {
	const source = createStore(0);
	const other = createStore(0);
	const gate = deferred<void>();
	const commits: string[] = [];
	function Peer() @{
		const n = use(other);
		useEffect(() => {
			if (n === 3 && mode === 'passive') update(2);
		}, [n]);
		<p>{String(n)}</p>
	}
	function App({ revision }: { revision: number }) @{
		const text = revision + '/' + use(source);
		if (revision === 1) use(gate.promise);
		useLayoutEffect(() => {
			commits.push(text);
		}, [text]);
		<output>{text}</output>
	}
	const view = mount(App, { revision: 0 });
	onTestFinished(view.unmount);
	const peer = mount(Peer);
	onTestFinished(peer.unmount);
	function update(revision: number) {
		startTransition(() => {
			source.update(revision);
			view.root.render(App, { revision });
		});
	}
	startTransition(() => other.update(1));
	flushSync(() => other.update(2));
	expect(peer.container.textContent).toBe('2');
	await act(async () => update(1));
	expect(view.container.textContent).toBe('0/0');
	await act(async () => other.update(3));
	expect(peer.container.textContent).toBe('3');
	if (mode === 'independent') expect(commits).toEqual(['0/0']);
	else expect(commits).toEqual(['0/0', '2/2']);
	await act(() => gate.resolve());
	expect(commits).toEqual(['0/0', mode === 'independent' ? '1/1' : '2/2']);
});

function mountPair(wait?: Promise<void>) {
	const source = createStore(0);
	const commits: string[] = [];
	let setRevision!: (n: number) => void;
	function App() @{
		const [revision, set] = useState(0);
		const value = use(source);
		if (wait && (revision === 1 || value === 1)) use(wait);
		const text = revision + '/' + value;
		useLayoutEffect(() => {
			setRevision = set;
			commits.push(text);
		}, [text]);
		<output>{text}</output>
	}
	const view = mount(App);
	onTestFinished(view.unmount);
	return { source, commits, setRevision };
}

// Per ReactUseStoreConsistency-test.js:1751.
it('keeps an early store write paired with state scheduled when the action finishes', async () => {
	const { source, commits, setRevision } = mountPair();
	const gate = deferred<void>();
	onTestFinished(() => gate.resolve());
	await act(() =>
		startTransition(async () => {
			source.update(1);
			await gate.promise;
			startTransition(() => setRevision(1));
		}),
	);
	expect(commits).toEqual(['0/0']);
	await act(() => gate.resolve());
	expect(commits).toEqual(['0/0', '1/1']);
});

// Per ReactUseStoreConsistency-test.js:1790.
it('links a repeated pending write to its suspended companion', async () => {
	const gate = deferred<void>();
	const { source, commits, setRevision } = mountPair(gate.promise);
	await act(async () => startTransition(() => source.update(1)));
	await act(async () =>
		startTransition(() => {
			source.update(1);
			setRevision(1);
		}),
	);
	await act(async () => startTransition(() => source.update(3)));
	expect(commits).toEqual(['0/0']);
	await act(() => gate.resolve());
	expect(commits).toEqual(['0/0', '1/3']);
});

// Per ReactUseStoreConsistency-test.js:1834,1839.
it.each(['sync', 'async'])('reveals matching parent and first read (%s)', async (mode) => {
	const detail = createStore(0);
	const earlier = deferred<void>();
	const action = deferred<void>();
	onTestFinished(() => action.resolve());
	const commits: string[] = [];
	let show!: (n: number) => void;
	function Detail({ revision }: { revision: number }) @{
		const text = revision + '/' + use(detail);
		useLayoutEffect(() => {
			commits.push(text);
		}, [text]);
		<output>{text}</output>
	}
	function App() @{
		const [revision, set] = useState(-1);
		useLayoutEffect(() => {
			show = set;
		}, []);
		if (revision === 0) use(earlier.promise);
		<div>{revision < 0 ? 'hidden' : <Detail revision={revision} />}</div>
	}
	const view = mount(App);
	onTestFinished(view.unmount);
	await act(async () => startTransition(() => show(0)));
	await act(async () =>
		startTransition(() => {
			show(1);
			detail.update(1);
			if (mode === 'async') return action.promise;
		}),
	);
	if (mode === 'async') {
		expect(view.container.textContent).toBe('hidden');
		await act(() => action.resolve());
	}
	expect(view.container.textContent).toBe('1/1');
	await act(() => earlier.resolve());
	expect(commits).toEqual(['1/1']);
});

function pendingReader(boundary: boolean) {
	const store = createStore(0);
	const gate = deferred<void>();
	onTestFinished(() => gate.resolve());
	let begin!: () => void;
	function Reader() @{
		const [pending, start] = useTransition();
		const value = use(store);
		if (value === 1) use(gate.promise);
		useLayoutEffect(() => {
			begin = () => start(() => store.update(1));
		}, []);
		<p>{(pending ? 'waiting' : 'ready') + value}</p>
	}
	function Screen() @{
		<Suspense fallback={<i>loading</i>}>
			<Reader />
		</Suspense>
	}
	const view = mount(boundary ? Screen : Reader);
	onTestFinished(view.unmount);
	return { store, begin, text: () => view.container.textContent };
}

// Two batches with distinct holds can become one through a later write.
// The original holders must both hear about their superseding value.
it.each([
	['held', false],
	['queued', false],
	['held', true],
	['queued', true],
] as const)(
	'releases a pending reader linked to a %s peer (boundary: %s)',
	async (mode, boundary) => {
		const a = pendingReader(boundary);
		const b = pendingReader(boundary);
		await act(() => {
			a.begin();
			if (mode === 'held') b.begin();
		});
		expect(a.text()).toBe('waiting0');
		expect(b.text()).toBe(mode === 'held' ? 'waiting0' : 'ready0');
		await act(async () => {
			if (mode === 'queued') b.store.update(3);
			startTransition(() => {
				a.store.update(2);
				b.store.update(2);
			});
		});
		expect([a.text(), b.text()]).toEqual(['ready2', 'ready2']);
	},
);

it('clears pending when only signals link a held store to a queued batch', async () => {
	const scope = createScope({ scopeKey: 'linked-store' });
	onTestFinished(() => scope.dispose());
	const revision$ = scope.signal$('revision', 0);
	const peer$ = scope.signal$('peer', 0);
	const store = createStore(0);
	const gate = deferred<void>();
	onTestFinished(() => gate.resolve());
	let begin!: () => void;
	function Reader() @{
		const [pending, start] = useTransition();
		const value = use(store);
		const revision = revision$.get();
		if (revision === 1) use(gate.promise);
		useLayoutEffect(() => {
			begin = () =>
				start(() => {
					store.update(1);
					revision$.set(1);
				});
		}, []);
		<p>{(pending ? 'waiting' : 'ready') + value + '/' + revision}</p>
	}
	const view = mount(Reader);
	onTestFinished(view.unmount);
	await act(() => begin());
	expect(view.container.textContent).toBe('waiting0/0');
	await act(async () => {
		startTransition(() => peer$.set(3));
		startTransition(() => {
			revision$.set(2);
			peer$.set(2);
		});
	});
	expect(view.container.textContent).toBe('ready1/2');
});

it.each(['explicit', 'implicit'])(
	'wakes a held %s reader when the action it joined is last to flush',
	async (mode) => {
		const reader = pendingReader(false);
		const action = deferred<void>();
		onTestFinished(() => action.resolve());
		let set!: (n: number) => void;
		function Peer() @{
			const [n, update] = useState(0);
			useLayoutEffect(() => {
				set = update;
			}, []);
			<p>{String(n)}</p>
		}
		// The first setter joins an existing batch before the store write.
		// The second links the group to the still-open outer action.
		function Link() @{
			const [n, local] = useState(0);
			const [pending, start] = useTransition();
			useLayoutEffect(() => {
				startTransition(() => local(3));
				start(() => {
					local(2);
					reader.store.update(2);
					set(2);
				});
			}, []);
			<p>{(pending ? 'waiting' : 'ready') + n}</p>
		}
		const peer = mount(Peer);
		onTestFinished(peer.unmount);
		const explicit = mode === 'explicit';
		await act(() => (explicit ? reader.begin() : reader.store.update(1)));
		let link!: ReturnType<typeof mount>;
		await act(async () => {
			startTransition(() => {
				set(3);
				link = mount(Link);
				return action.promise;
			});
		});
		onTestFinished(link.unmount);
		const screen = () => [reader.text(), peer.container.textContent, link.container.textContent];
		expect(screen()).toEqual([explicit ? 'waiting0' : 'ready0', '0', 'waiting0']);
		await act(() => action.resolve());
		expect(screen()).toEqual(['ready2', '2', 'ready2']);
	},
);

it('retries both boundaries when a synchronous replacement also suspends', async () => {
	const store = createStore(0);
	const first = deferred<void>();
	const second = deferred<void>();
	const replacement = deferred<void>();
	onTestFinished(() => first.resolve());
	onTestFinished(() => second.resolve());
	onTestFinished(() => replacement.resolve());
	let begin!: () => void;
	function Child({ n, left }: { n: number; left: boolean }) @{
		if (n === 1) use(left ? first.promise : second.promise);
		if (n === 2 && left) use(replacement.promise);
		<span>{String(n)}</span>
	}
	function App() @{
		const [pending, start] = useTransition();
		const n = use(store);
		useLayoutEffect(() => {
			begin = () => start(() => store.update(1));
		}, []);
		<div>
			{pending ? 'waiting' : 'ready'}
			<Suspense fallback={<i>L</i>}>
				<Child n={n} left={true} />
			</Suspense>
			<Suspense fallback={<i>R</i>}>
				<Child n={n} left={false} />
			</Suspense>
		</div>
	}
	const view = mount(App);
	onTestFinished(view.unmount);
	await act(() => begin());
	expect(view.container.textContent).toBe('waiting00');
	flushSync(() => store.update(2));
	expect(view.container.textContent).toBe('waiting00');
	await act(() => replacement.resolve());
	expect(view.container.textContent).toBe('ready22');
	await act(() => {
		first.resolve();
		second.resolve();
	});
	expect(view.container.textContent).toBe('ready22');
});
