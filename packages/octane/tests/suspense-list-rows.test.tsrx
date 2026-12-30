import { describe, expect, it } from 'vitest';
import { Activity, createElement, use, useState, useTransition } from 'octane';
import { act, mount } from './_helpers';

// Rows of one list that suspend in the same boundary. Every row's request must
// start in the pass that first reaches the list, not one row per retry, and the
// boundary must still show only complete, current content.

interface Request {
	id: number;
	promise: Promise<string>;
	resolve: (value: string) => void;
	reject: (reason: unknown) => void;
}

function createLoader() {
	const requests = new Map<number, Request>();
	return {
		requests,
		load(id: number): Promise<string> {
			let request = requests.get(id);
			if (request === undefined) {
				let resolve!: (value: string) => void;
				let reject!: (reason: unknown) => void;
				const promise = new Promise<string>((done, fail) => {
					resolve = done;
					reject = fail;
				});
				request = { id, promise, resolve, reject };
				requests.set(id, request);
			}
			return request.promise;
		},
		started(): number[] {
			return [...requests.keys()];
		},
		resolveAll() {
			for (const request of requests.values()) request.resolve(`v${request.id}`);
		},
	};
}
type Loader = ReturnType<typeof createLoader>;

// Spends longer than a transition slice's 5 ms budget, so the slice yields at
// its next check.
function burnSlice(burn: boolean | undefined): void {
	if (!burn) return;
	const end = performance.now() + 6;
	while (performance.now() < end) {
		// deliberate CPU work
	}
}

// The request starts in the row's own render.
function LazyRow(props: { id: number; loader: Loader; burn?: boolean }) @{
	burnSlice(props.burn);
	const value = use(props.loader.load(props.id));
	<li>{value as string}</li>
}

// A row that never suspends, between rows that do.
function PlainRow(props: { id: number }) @{
	<li>{`p${props.id}`}</li>
}

interface ListApi {
	setGen?: (gen: number) => void;
	setSize?: (size: number) => void;
	setGenUrgently?: (gen: number) => void;
	isPending?: boolean;
}

// `burn` spends a slice budget during a transition update: -1 in the list's
// parent before any row renders, or k in row k before it suspends.
function List(props: { loader: Loader; size: number; api: ListApi; burn?: number }) @{
	const [gen, setGen] = useState(0);
	const [size, setSize] = useState(props.size);
	const updated = gen > 0 || size !== props.size;
	burnSlice(updated && props.burn === -1);
	const [isPending, start] = useTransition();
	props.api.setGen = (next) => start(() => setGen(next));
	props.api.setSize = (next) => start(() => setSize(next));
	props.api.setGenUrgently = setGen;
	props.api.isPending = isPending;
	const rows = Array.from({ length: size }, (_, k) => ({ k, id: gen * 100 + k }));
	<ul>
		@try {
			@for (const row of rows; key row.k) {
				@if (row.k % 3 === 2) {
					<PlainRow id={row.id} />
				} @else {
					<LazyRow id={row.id} loader={props.loader} burn={updated && props.burn === row.k} />
				}
			}
		} @pending {
			<li>{'loading'}</li>
		} @catch (error) {
			<li>{`error: ${(error as Error).message}`}</li>
		}
	</ul>
}

// The rows in a hidden Activity, which keeps what a suspended render finished
// and retries the rest. A fill spends a slice budget where `burn` says, as in
// List. With `gate`, a request after the list suspends in the same pass: a
// branch renders in place once the slice has yielded, where a component or
// list would wait for a later slice.
function HiddenList(props: { loader: Loader; api: ListApi; burn: number; gate?: boolean }) @{
	const [size, setSize] = useState(0);
	const [, start] = useTransition();
	props.api.setSize = (next) => start(() => setSize(next));
	burnSlice(size > 0 && props.burn === -1);
	const rows = Array.from({ length: size }, (_, k) => ({ k, id: k }));
	<ul>
		<Activity mode="hidden">
			@for (const row of rows; key row.k) {
				@if (row.k % 3 === 2) {
					<PlainRow id={row.id} />
				} @else {
					<LazyRow id={row.id} loader={props.loader} burn={props.burn === row.k} />
				}
			}
			@if (props.gate && size > 0) {
				<li>{use(props.loader.load(99)) as string}</li>
			}
		</Activity>
	</ul>
}

// Committed host rows that each gain a component, which upgrades the de-opt
// list to Blocks that adopt those rows. Row 0 spends the slice budget without
// suspending, so the others render in later slices.
function UpgradeRow(props: { id: number; loader: Loader }) {
	if (props.id === 0) {
		burnSlice(true);
		return createElement('span', null, 'v0');
	}
	return createElement('span', null, use(props.loader.load(props.id)));
}
function UpgradeRows(props: { on: boolean; loader: Loader }) {
	return createElement(
		'ol',
		null,
		[0, 1, 2].map((id) =>
			createElement(
				'li',
				{ key: id },
				createElement('input', { 'data-row': id }),
				props.on && createElement(UpgradeRow, { id, loader: props.loader }),
			),
		),
	);
}
function HiddenUpgrade(props: { loader: Loader; api: ListApi }) @{
	const [on, setOn] = useState(false);
	const [, start] = useTransition();
	props.api.setSize = (next) => start(() => setOn(next > 0));
	<div>
		<Activity mode="hidden">
			<UpgradeRows on={on} loader={props.loader} />
			@if (on) {
				<p>{use(props.loader.load(99)) as string}</p>
			}
		</Activity>
	</div>
}

const text = (container: HTMLElement) =>
	[...container.querySelectorAll('li')]
		.filter((li) => li.style.display !== 'none')
		.map((li) => li.textContent)
		.join(' ');

describe('suspending rows of one list', () => {
	it('start every request in the first pass and reveal together', async () => {
		const loader = createLoader();
		const view = mount(List, { loader, size: 6, api: {} });
		expect(text(view.container)).toBe('loading');
		// Before any data arrives, every suspending row has asked for its data.
		expect(loader.started()).toEqual([0, 1, 3, 4]);
		await act(async () => {
			loader.resolveAll();
		});
		expect(text(view.container)).toBe('v0 v1 p2 v3 v4 p5');
		view.unmount();
	});

	it('start every request of a transition update and hold the committed rows until all land', async () => {
		const loader = createLoader();
		const api: ListApi = {};
		const view = mount(List, { loader, size: 6, api });
		await act(async () => {
			loader.resolveAll();
		});
		expect(text(view.container)).toBe('v0 v1 p2 v3 v4 p5');

		await act(async () => {
			api.setGen!(1);
		});
		expect(loader.started()).toEqual([0, 1, 3, 4, 100, 101, 103, 104]);
		// Rows that rendered after a suspended row, including the ones that never
		// suspend, still show the committed screen.
		expect(text(view.container)).toBe('v0 v1 p2 v3 v4 p5');
		expect(api.isPending).toBe(true);

		await act(async () => {
			loader.requests.get(100)!.resolve('v100');
			loader.requests.get(103)!.resolve('v103');
		});
		expect(text(view.container)).toBe('v0 v1 p2 v3 v4 p5');

		await act(async () => {
			loader.resolveAll();
		});
		expect(text(view.container)).toBe('v100 v101 p102 v103 v104 p105');
		expect(api.isPending).toBe(false);
		view.unmount();
	});

	// A transition renders in time slices. Wherever a slice yields, the rows
	// after it still start their requests before the list suspends.
	for (const [where, burn] of [
		['before the first row', -1],
		['after a row suspended', 0],
	] as const) {
		it(`start every request of a transition update when its slice yields ${where}`, async () => {
			const loader = createLoader();
			const api: ListApi = {};
			const view = mount(List, { loader, size: 6, api, burn });
			await act(async () => {
				loader.resolveAll();
			});
			expect(text(view.container)).toBe('v0 v1 p2 v3 v4 p5');

			await act(async () => {
				api.setGen!(1);
			});
			expect(loader.started()).toEqual([0, 1, 3, 4, 100, 101, 103, 104]);
			expect(text(view.container)).toBe('v0 v1 p2 v3 v4 p5');
			expect(api.isPending).toBe(true);

			await act(async () => {
				loader.resolveAll();
			});
			expect(text(view.container)).toBe('v100 v101 p102 v103 v104 p105');
			expect(api.isPending).toBe(false);
			view.unmount();
		});

		it(`start every request of a transition fill when its slice yields ${where}`, async () => {
			const loader = createLoader();
			const api: ListApi = {};
			const view = mount(List, { loader, size: 0, api, burn });
			expect(text(view.container)).toBe('');

			await act(async () => {
				api.setSize!(6);
			});
			expect(loader.started()).toEqual([0, 1, 3, 4]);
			expect(text(view.container)).toBe('');
			expect(api.isPending).toBe(true);

			await act(async () => {
				loader.resolveAll();
			});
			expect(text(view.container)).toBe('v0 v1 p2 v3 v4 p5');
			expect(api.isPending).toBe(false);
			view.unmount();
		});
	}

	it('discard a hidden Activity fill whose transition slice yields before its rows suspend', async () => {
		const loader = createLoader();
		const api: ListApi = {};
		const view = mount(HiddenList, { loader, api, burn: -1 });
		const rows = () =>
			[...view.container.querySelectorAll('li')]
				.map((li) => li.textContent)
				.filter((value) => value !== '')
				.join(' ');
		await act(async () => {
			api.setSize!(6);
		});
		expect(loader.started()).toEqual([0, 1, 3, 4]);
		// As in a fill that suspends in one pass, none of its rows stay.
		expect(rows()).toBe('');

		await act(async () => {
			loader.resolveAll();
		});
		expect(rows()).toBe('v0 v1 p2 v3 v4 p5');
		view.unmount();
	});

	it('discard a hidden Activity fill with a suspended row when a suspension after it ends the pass', async () => {
		const loader = createLoader();
		const api: ListApi = {};
		const view = mount(HiddenList, { loader, api, burn: 0, gate: true });
		const rows = () =>
			[...view.container.querySelectorAll('li')]
				.map((li) => li.textContent)
				.filter((value) => value !== '')
				.join(' ');
		await act(async () => {
			api.setSize!(6);
		});
		// Row 0 suspended, and the gate's suspension ended the pass before the
		// rows left for later slices ran. The fill they belong to goes too.
		expect(loader.started()).toEqual([0, 99]);
		expect(rows()).toBe('');

		await act(async () => {
			loader.resolveAll();
		});
		expect(loader.started()).toEqual([0, 99, 1, 3, 4]);
		expect(rows()).toBe('');

		await act(async () => {
			loader.resolveAll();
		});
		expect(rows()).toBe('v0 v1 p2 v3 v4 p5 v99');
		view.unmount();
	});

	it('upgrade the committed rows again after a suspension after the list drops a sliced upgrade', async () => {
		const loader = createLoader();
		const api: ListApi = {};
		const view = mount(HiddenUpgrade, { loader, api });
		const inputs = [...view.container.querySelectorAll('input')];
		const rows = () => [...view.container.querySelectorAll('li')].map((li) => li.textContent);
		await act(async () => {
			api.setSize!(1);
		});
		// The gate's suspension ended the pass before rows 1 and 2 rendered. The
		// unfinished upgrade goes, and the committed rows wait to be adopted again.
		expect(loader.started()).toEqual([99]);
		expect(rows()).toEqual(['', '', '']);

		await act(async () => {
			loader.resolveAll();
		});
		expect(loader.started()).toEqual([99, 1, 2]);
		expect(rows()).toEqual(['', '', '']);

		await act(async () => {
			loader.resolveAll();
		});
		expect(rows()).toEqual(['v0', 'v1', 'v2']);
		expect([...view.container.querySelectorAll('input')]).toEqual(inputs);
		view.unmount();
	});

	it('wait for an earlier pending row before reporting a later row error', async () => {
		const loader = createLoader();
		const view = mount(List, { loader, size: 2, api: {} });
		expect(loader.started()).toEqual([0, 1]);
		await act(async () => {
			loader.requests.get(1)!.reject(new Error('row 1'));
		});
		expect(text(view.container)).toBe('loading');
		await act(async () => {
			loader.requests.get(0)!.resolve('v0');
		});
		expect(text(view.container)).toBe('error: row 1');
		view.unmount();
	});

	it('start every request of an urgent update behind the fallback', async () => {
		const loader = createLoader();
		const api: ListApi = {};
		const view = mount(List, { loader, size: 3, api });
		await act(async () => {
			loader.resolveAll();
		});
		await act(async () => {
			api.setGenUrgently!(1);
		});
		expect(loader.started()).toEqual([0, 1, 100, 101]);
		expect(text(view.container)).toBe('loading');
		await act(async () => {
			loader.resolveAll();
		});
		expect(text(view.container)).toBe('v100 v101 p102');
		view.unmount();
	});
});
