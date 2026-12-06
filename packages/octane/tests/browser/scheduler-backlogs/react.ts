import {
	Activity,
	Suspense,
	createElement as h,
	startTransition,
	useActionState,
	useTransition,
	useInsertionEffect,
	useLayoutEffect,
	useState,
	use,
	useEffect,
	useDeferredValue,
	memo,
	type FormEvent,
} from 'react';
import { createRoot } from 'react-dom/client';
import {
	EXPECTED_INPUT,
	burn,
	commit,
	completeSource,
	cold,
	blocked,
	count,
	effect,
	input,
	observe,
	scenario,
	state,
	task,
	workMs,
} from './shared.js';
function Draft({ start }: { start: () => void }) {
	const [draft, setDraft] = useState('');
	return h(
		'section',
		null,
		h('input', {
			id: 'draft',
			value: draft,
			onInput: (event: FormEvent<HTMLInputElement>) => setDraft(input(event.nativeEvent, start)),
		}),
		h('output', { id: 'draft-output' }, draft),
	);
}
function App() {
	const [value, dispatch, pending] = useActionState((previous: number) => {
		const finish = () => {
			observe(previous + 1);
			if (previous + 1 === count) completeSource();
			return previous + 1;
		};
		return cold || (blocked && previous === 0) ? task().then(finish) : finish();
	}, 0);
	useLayoutEffect(() => commit(value, pending));
	useEffect(effect);
	if (state.startedAt) burn(workMs);
	return h(
		'main',
		null,
		h(Draft, {
			start: () =>
				startTransition(() => {
					for (let i = 0; i < count; i++) dispatch();
				}),
		}),
		h('output', { id: 'result' }, String(value)),
		h('span', { id: 'pending' }, String(pending)),
	);
}
const Slow = memo(function Slow({ value }: { value: number }) {
	if (value) burn(workMs * count);
	useLayoutEffect(() => {
		if (value) {
			observe(value);
			completeSource();
		}
		commit(value);
	});
	useEffect(effect);
	return h('output', { id: 'result' }, String(value));
});
function SlowRow({ index, label }: { index: number; label: string }) {
	if (label !== 'initial' || state.startedAt > 0) burn(workMs);
	return h('li', null, `${label}:${index}`);
}
const SlowDeferredList = memo(function SlowDeferredList({ value }: { value: number }) {
	useLayoutEffect(() => {
		if (value) {
			observe(value);
			completeSource();
		}
		commit(value);
	});
	useEffect(effect);
	return h(
		'section',
		null,
		h('output', { id: 'result' }, String(value)),
		h(
			'ul',
			{ id: 'rows' },
			value
				? Array.from({ length: count }, (_, index) =>
						h(SlowRow, { key: index, index, label: String(value) }),
					)
				: null,
		),
	);
});
function Deferred() {
	const [value, setValue] = useState(0);
	const deferred = useDeferredValue(value);
	return h(
		'main',
		null,
		h(Draft, {
			start: () => {
				void (cold ? task() : Promise.resolve()).then(() => setValue(count));
			},
		}),
		scenario === 'deferred-list'
			? h(SlowDeferredList, { value: deferred })
			: h(Slow, { value: deferred }),
	);
}
const SlowQueryList = memo(function SlowQueryList({ query }: { query: string }) {
	return h(
		'section',
		null,
		h('output', { id: 'result' }, query ? String(count) : '0'),
		h('output', { id: 'query-output' }, query),
		h(
			'ul',
			{ id: 'rows' },
			query
				? Array.from({ length: count }, (_, index) =>
						h(SlowRow, { key: index, index, label: query }),
					)
				: null,
		),
	);
});
let observedTransitionFinal = false;
function TransitionList() {
	const [draft, setDraft] = useState('');
	const [query, setQuery] = useState(scenario === 'transition-list-update' ? 'initial' : '');
	const [isPending, start] = useTransition();
	useLayoutEffect(() => {
		const complete = query === EXPECTED_INPUT && !isPending;
		if (complete && !observedTransitionFinal) {
			observedTransitionFinal = true;
			observe(count);
			completeSource();
		}
		commit(query ? count : 0, isPending, complete);
	});
	useEffect(effect);
	return h(
		'main',
		null,
		h(
			'section',
			null,
			h('input', {
				id: 'draft',
				value: draft,
				onInput: (event: FormEvent<HTMLInputElement>) => {
					const next = input(event.nativeEvent, () => {});
					setDraft(next);
					start(() => setQuery(next));
				},
			}),
			h('output', { id: 'draft-output' }, draft),
		),
		h('span', { id: 'pending' }, String(isPending)),
		scenario === 'suspense-transition-list'
			? h(
					Suspense,
					{ fallback: h('span', { id: 'fallback' }, 'loading') },
					h(SlowQueryList, { query }),
				)
			: h(SlowQueryList, { query }),
	);
}
const SlowHiddenRows = memo(function SlowHiddenRows({ query }: { query: string }) {
	useInsertionEffect(() => {
		if (query === EXPECTED_INPUT && !observedTransitionFinal) {
			observedTransitionFinal = true;
			queueMicrotask(() => {
				observe(count);
				completeSource();
				commit(count, false, true);
			});
		}
	}, [query]);
	return h(
		'section',
		null,
		h('output', { id: 'result' }, query ? String(count) : '0'),
		h('output', { id: 'query-output' }, query),
		h(
			'ul',
			{ id: 'rows' },
			query
				? Array.from({ length: count }, (_, index) =>
						h(SlowRow, { key: index, index, label: query }),
					)
				: null,
		),
	);
});
function ActivityPrerender() {
	const [draft, setDraft] = useState('');
	const [query, setQuery] = useState('');
	const [isPending, start] = useTransition();
	useLayoutEffect(() => {
		commit(query ? count : 0, isPending, false);
	});
	useEffect(effect);
	return h(
		'main',
		null,
		h(
			'section',
			null,
			h('input', {
				id: 'draft',
				value: draft,
				onInput: (event: FormEvent<HTMLInputElement>) => {
					const next = input(event.nativeEvent, () => {});
					setDraft(next);
					start(() => setQuery(next));
				},
			}),
			h('output', { id: 'draft-output' }, draft),
		),
		h('span', { id: 'pending' }, String(isPending)),
		h(Activity, { mode: 'hidden', children: h(SlowHiddenRows, { query }) }),
	);
}
let resolveReveal!: (value: string) => void;
const revealPromise = new Promise<string>((resolve) => {
	resolveReveal = resolve;
});
const SlowRevealList = memo(function SlowRevealList({ resource }: { resource: Promise<string> }) {
	const value = use(resource);
	useLayoutEffect(() => {
		if (!observedTransitionFinal) {
			observedTransitionFinal = true;
			observe(count);
			completeSource();
		}
		commit(count, false, true);
	});
	useEffect(effect);
	return h(
		'section',
		null,
		h('output', { id: 'result' }, String(count)),
		h(
			'ul',
			{ id: 'rows' },
			Array.from({ length: count }, (_, index) => h(SlowRow, { key: index, index, label: value })),
		),
	);
});
function SuspenseReveal() {
	const [resource, setResource] = useState<Promise<string> | null>(null);
	useEffect(() => {
		startTransition(() => setResource(revealPromise));
	}, []);
	return h(
		'main',
		null,
		h(Draft, {
			start: () => {
				resolveReveal('revealed');
			},
		}),
		resource
			? h(
					Suspense,
					{ fallback: h('span', { id: 'fallback', 'data-suspended': 'true' }, 'loading') },
					h(SlowRevealList, { resource }),
				)
			: h('span', { id: 'pre-fallback' }, 'init'),
	);
}
const root = createRoot(document.querySelector('#root')!);
root.render(
	h(
		scenario === 'deferred' || scenario === 'deferred-list'
			? Deferred
			: scenario === 'transition-list' ||
				  scenario === 'transition-list-update' ||
				  scenario === 'suspense-transition-list'
				? TransitionList
				: scenario === 'activity-prerender'
					? ActivityPrerender
					: scenario === 'suspense-reveal'
						? SuspenseReveal
						: App,
	),
);
window.__schedulerDispose = () => root.unmount();
state.readyAt = performance.now();
