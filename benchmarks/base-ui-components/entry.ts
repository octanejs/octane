import { createRoot, flushSync } from 'octane';
import { Toast } from '@octanejs/base-ui';
import { App, type AppProps, type Lane } from './App.tsrx';
import { INSTANCE_COUNT, LANES, UPDATE_COUNT, operationsFor } from './contract.mjs';

type Operation = 'mount' | 'rerender' | 'open';

const requestedLane = new URLSearchParams(location.search).get('lane') ?? 'select';
if (!LANES.includes(requestedLane)) throw new Error(`Unknown lane: ${requestedLane}`);
const lane = requestedLane as Lane;
const app = document.getElementById('app');
if (!app) throw new Error('Missing Base UI benchmark container');
const container: HTMLElement = app;
const indices = Object.freeze(Array.from({ length: INSTANCE_COUNT }, (_, index) => index));

let root: ReturnType<typeof createRoot> | null = null;
let props: AppProps | null = null;

function ensure(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(`${lane}: ${message}`);
}

function render(): void {
	ensure(root !== null && props !== null, 'the fixture is not prepared');
	const state = props;
	const target = root;
	flushSync(() => target.render(App, state));
}

function addToasts(): void {
	ensure(props !== null, 'the fixture is not prepared');
	const { manager } = props;
	flushSync(() => {
		for (const index of indices) {
			manager.add({ title: `Saved ${index}`, description: `Item ${index} was saved.` });
		}
	});
}

// Passive effects run after paint, so wait for the frame after the next one.
function nextFrame(): Promise<void> {
	return new Promise((resolve) =>
		requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0))),
	);
}

async function waitUntil(predicate: () => boolean, phase: string): Promise<void> {
	const deadline = performance.now() + 10_000;
	while (!predicate()) {
		ensure(performance.now() < deadline, `${phase} timed out`);
		await nextFrame();
	}
}

function popups(): number {
	return document.querySelectorAll('[data-popup]').length;
}

async function cleanup(): Promise<void> {
	const target = root;
	root = null;
	props = null;
	if (target === null) return;
	flushSync(() => target.unmount());
	await waitUntil(() => container.childNodes.length === 0 && popups() === 0, 'teardown');
}

async function prepare(operation: Operation): Promise<void> {
	ensure(operationsFor(lane).includes(operation), `unsupported operation ${operation}`);
	await cleanup();
	root = createRoot(container);
	props = {
		lane,
		indices,
		generation: 0,
		open: false,
		manager: Toast.createToastManager(),
	};
	if (operation !== 'mount' || lane === 'toast') render();
	// Let mount effects, positioning, and toast measurement settle outside the
	// timed region. The provider subscribes to its manager in a passive effect.
	await nextFrame();
	if (operation !== 'mount' && lane === 'toast') {
		addToasts();
		await waitUntil(
			() => container.querySelectorAll('[data-row]').length === INSTANCE_COUNT,
			'seeding',
		);
	}
}

function run(operation: Operation): void {
	ensure(props !== null, 'the fixture is not prepared');
	if (operation === 'mount') {
		if (lane === 'toast') addToasts();
		else render();
	} else if (operation === 'rerender') {
		for (let index = 0; index < UPDATE_COUNT; index++) {
			props = { ...props, generation: props.generation + 1 };
			render();
		}
	} else {
		props = { ...props, open: true };
		render();
	}
}

function verify(operation: Operation) {
	ensure(props !== null, 'the fixture is not prepared');
	const rows = container.querySelectorAll('[data-row]');
	ensure(rows.length === INSTANCE_COUNT, `expected ${INSTANCE_COUNT} rows, got ${rows.length}`);
	for (const row of rows) {
		ensure(
			row.getAttribute('data-generation') === String(props.generation),
			`a row missed parent generation ${props.generation}`,
		);
	}
	const open = popups();
	ensure(
		open === (operation === 'open' ? INSTANCE_COUNT : 0),
		`expected ${operation === 'open' ? INSTANCE_COUNT : 0} open popups, got ${open}`,
	);
	return { rows: rows.length, generation: props.generation, popups: open };
}

const benchmarkWindow = window as typeof window & {
	__ready?: boolean;
	__baseUIBench?: {
		prepare: typeof prepare;
		run: typeof run;
		verify: typeof verify;
		cleanup: typeof cleanup;
	};
};
benchmarkWindow.__baseUIBench = { prepare, run, verify, cleanup };
benchmarkWindow.__ready = true;
