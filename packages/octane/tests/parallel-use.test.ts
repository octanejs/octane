import { describe, it, expect } from 'vitest';
import { compile } from 'octane/compiler';
import { prerender } from 'octane/static';
import { renderToString } from 'octane/server';
import * as SignalsClientRuntime from 'octane/signals/client';
import { flushSync, hydrateRoot } from '../src/index';
import { mount, act, flushEffects } from './_helpers';
import { loadCompiledFixtureSource } from './_server-fixture';
import {
	ChainHost,
	DependentChain,
	BatchCatch,
	ElseIfDirectUse,
	BracelessDirectUse,
	NestedIfDirectUse,
	ConditionalDirectUseWarmHost,
	GatedHost,
	ImportedHookHost,
	ImportedHookTwiceHost,
	ImportedCapturedHookHost,
	ImportedDependentHookHost,
	AdjacentPanelsHost,
	SyncWarmBranchesHost,
	EarlyReturnPanelsHost,
	VersionedSiblingsHost,
	RepeatedPanelsHost,
	ManyRepeatedPanelsHost,
	SetupValueParallelHost,
	DriftedWarmParent,
	DriftedWarmBoundary,
	OrdinaryMemoRoot,
	IndependentWarmPanels,
	IndependentWarmRoot,
} from './_fixtures/parallel-use.tsrx';

// Runtime behavior of the compiler's unconditional parallel-use pipeline.

describe('ordinary functions named use', () => {
	const compileOptions = { hmr: false, dev: false };

	it.each(['client', 'server'] as const)(
		'preserves call order and arguments for an imported alias in %s',
		(mode) => {
			const calls: string[] = [];
			const { App } = loadCompiledFixtureSource(
				`
				import { format as use } from './formatter';
				export function App({ read }) @{
					const first = use(read('a'));
					const second = use(read('b'));
					<output>{(first + ',' + second) as string}</output>
				}
				`,
				{
					id: 'ordinary-use-import.tsrx',
					mode,
					compileOptions,
					runtimeModules: {
						'./formatter': {
							format(...args: string[]) {
								calls.push('call:' + args.join(':'));
								return args[0].toUpperCase();
							},
						},
					},
				},
			);
			const props = {
				read(label: string) {
					calls.push('arg:' + label);
					return label;
				},
			};
			if (mode === 'server') {
				expect(renderToString(App, props).html).toContain('<output>A,B</output>');
			} else {
				const root = mount(App, props);
				try {
					expect(root.find('output').textContent).toBe('A,B');
				} finally {
					root.unmount();
				}
			}
			expect(calls).toEqual(['arg:a', 'call:a', 'arg:b', 'call:b']);
		},
	);

	it.each([
		["import { createContext, use } from 'octane';", 'use'],
		["import { createContext, use as read } from 'octane';", 'read'],
		["import { createContext } from 'octane';", 'use'],
	])('preserves the builtin and a local call in SSR (%s)', (imports, call) => {
		const { App } = loadCompiledFixtureSource(
			`
			${imports}
			const Context = createContext('current');
			function Local({ use }) @{
				<output>{use('local') as string}</output>
			}
			export function App({ format }) @{
				const current = ${call}(Context);
				<section><p>{current as string}</p><Local use={format} /></section>
			}
			`,
			{ id: 'builtin-use-provenance.tsrx', mode: 'server', compileOptions },
		);
		const { html } = renderToString(App, {
			format: (...args: unknown[]) => args.map(String).join(':'),
		});
		expect(html).toContain('<p>current</p>');
		expect(html).toContain('<output>local</output>');
	});
});

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (v: T) => void;
	reject: (e: any) => void;
}
function deferred<T>(): Deferred<T> {
	let resolve!: (v: T) => void, reject!: (e: any) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe('parallel use() — discarded first-mount creations', () => {
	it.each([
		['root', DriftedWarmParent],
		['boundary', DriftedWarmBoundary],
	] as const)('retains a refreshed warmed request through a %s retry', async (_kind, Parent) => {
		const parent = deferred<string>();
		const record = { version: 1 };
		const requests: Array<{ version: number } & Deferred<string>> = [];
		const load = (version: number) => {
			const request = { version, ...deferred<string>() };
			requests.push(request);
			return request.promise;
		};
		const rendered = mount(Parent, { gate: parent.promise, record, load });
		try {
			expect(requests.map((request) => request.version)).toEqual([1]);
			record.version = 2;
			await act(() => parent.resolve('parent'));
			expect(requests.map((request) => request.version)).toEqual([1, 2]);
			await act(() => requests[1].resolve('current'));
			expect(rendered.find('.drifted-warm-value').textContent).toBe('current');
			expect(requests.map((request) => request.version)).toEqual([1, 2]);
		} finally {
			rendered.unmount();
		}
	});
});

// One deferred per (level, version) key, with a call log — the chain tests
// assert WHEN each fetch started, which is the whole point of warming.
function chainFetcher() {
	const calls: string[] = [];
	const jobs = new Map<string, Deferred<string>>();
	const fetch = (level: number, version: number): Promise<string> => {
		const key = `${level}:${version}`;
		calls.push(key);
		let d = jobs.get(key);
		if (d === undefined) {
			d = deferred<string>();
			jobs.set(key, d);
		}
		return d.promise;
	};
	const settle = (level: number, version: number) =>
		jobs.get(`${level}:${version}`)!.resolve(`v${version}-L${level}`);
	return { calls, fetch, settle };
}

function resourceFetcher() {
	const calls: string[] = [];
	const jobs = new Map<string, Deferred<string>>();
	const load = (resource: string, version: number): Promise<string> => {
		const key = `${resource}:${version}`;
		calls.push(key);
		let job = jobs.get(key);
		if (job === undefined) {
			job = deferred<string>();
			jobs.set(key, job);
		}
		return job.promise;
	};
	const settle = (resource: string, version: number) =>
		jobs.get(`${resource}:${version}`)!.resolve(`${resource}-v${version}`);
	return { calls, load, settle };
}

function freshResourceFetcher() {
	const calls: string[] = [];
	const jobs = new Map<string, Deferred<string>[]>();
	const load = (resource: string, version: number): Promise<string> => {
		const key = `${resource}:${version}`;
		calls.push(key);
		const job = deferred<string>();
		const list = jobs.get(key);
		if (list === undefined) jobs.set(key, [job]);
		else list.push(job);
		return job.promise;
	};
	const settleRound = async (version: number) => {
		await act(() => {
			for (const resource of ['activity', 'activity-summary', 'insights', 'insights-chart']) {
				const list = jobs.get(`${resource}:${version}`)!;
				list[list.length - 1].resolve(`${resource}-v${version}`);
			}
		});
	};
	return { calls, load, settleRound };
}

const KEYED_PANELS_SOURCE = `
	import { use } from 'octane';

	const PANELS = ['activity', 'insights'];

	function ProjectHeader(props) @{
		const value = use(props.load('project', props.version));
		<span class="keyed-project">{value as string}</span>
	}

	function ActivityPanel(props) @{
		const value = use(props.load('activity', props.version));
		<span class="keyed-panel" data-panel="activity">{value as string}</span>
	}

	function InsightsPanel(props) @{
		const value = use(props.load('insights', props.version));
		<span class="keyed-panel" data-panel="insights">{value as string}</span>
	}

	function Dashboard(props) @{
		<section class="keyed-dashboard">
			<ProjectHeader load={props.load} version={props.version} />
			@for (const panel of PANELS; key panel) {
				@if (panel === 'activity') {
					<ActivityPanel load={props.load} version={props.version} />
				} @else {
					<InsightsPanel load={props.load} version={props.version} />
				}
			}
		</section>
	}

	export function KeyedListHost(props) @{
		<>
			@try {
				<Dashboard load={props.load} version={props.version} />
			} @pending {
				<span class="keyed-pending">loading</span>
			}
		</>
	}
`;

const TRANSITION_PANELS_SOURCE = `
	import { Suspense, startTransition, use, useState } from 'octane';

	const PANELS = ['activity', 'insights'];

	function ProjectBadge(props) @{
		const badge = use(props.load('badge', props.version));
		<span class="transition-badge">{badge as string}</span>
	}

	function ProjectOwner(props) @{
		const owner = use(props.load('owner', props.version, props.project));
		<span class="transition-owner">{owner as string}</span>
	}

	function ProjectHeader(props) @{
		const project = use(props.load('project', props.version));
		<section class="transition-project">
			<span class="transition-project-value">{project as string}</span>
			<div class="transition-project-meta">
				<ProjectBadge load={props.load} version={props.version} />
				<ProjectOwner load={props.load} version={props.version} project={project} />
			</div>
		</section>
	}

	function ActivityPanel(props) @{
		const value = use(props.load('activity', props.version));
		<span class="transition-panel" data-panel="activity">{value as string}</span>
	}

	function InsightsPanel(props) @{
		const value = use(props.load('insights', props.version));
		<span class="transition-panel" data-panel="insights">{value as string}</span>
	}

	function Dashboard(props) @{
		<main class="transition-dashboard" data-version={props.version as string}>
			<ProjectHeader load={props.load} version={props.version} />
			@for (const panel of PANELS; key panel) {
				@if (panel === 'activity') {
					<ActivityPanel load={props.load} version={props.version} />
				} @else {
					<InsightsPanel load={props.load} version={props.version} />
				}
			}
		</main>
	}

	export function TransitionPanels(props) @{
		const [version, setVersion] = useState(props.initialVersion ?? 0);
		<div>
			<button class="transition-bump" onClick={() => startTransition(() => setVersion(value => value + 1))}>next</button>
			<button class="transition-urgent" onClick={() => setVersion(2)}>urgent</button>
			<span class="transition-shell">{'shell-' + version}</span>
			<Suspense fallback={<span class="transition-pending">loading</span>}>
				<Dashboard load={props.load} version={version} />
			</Suspense>
		</div>
	}
`;

describe('parallel use() — independent asynchronous keyed-list children', () => {
	it('starts each transition request once while preserving its dependent second wave', async () => {
		const client = loadCompiledFixtureSource(TRANSITION_PANELS_SOURCE, {
			id: 'warmed-transition-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		const root = mount(client.TransitionPanels, { load: resources.load });

		try {
			expect(resources.calls).toEqual(['project:0', 'badge:0', 'activity:0', 'insights:0']);
			expect(root.find('.transition-pending').textContent).toBe('loading');

			await act(() => {
				resources.settle('badge', 0);
				resources.settle('activity', 0);
				resources.settle('insights', 0);
				resources.settle('project', 0);
			});
			expect(resources.calls).toEqual([
				'project:0',
				'badge:0',
				'activity:0',
				'insights:0',
				'owner:0',
			]);
			await act(() => resources.settle('owner', 0));

			const dashboard = root.find('.transition-dashboard');
			const panels = root.findAll('.transition-panel');
			expect(panels.map((node) => node.textContent)).toEqual(['activity-v0', 'insights-v0']);
			expect(dashboard.getAttribute('data-version')).toBe('0');
			expect(root.find('.transition-shell').textContent).toBe('shell-0');
			expect(root.find('.transition-owner').textContent).toBe('owner-v0');

			root.click('.transition-bump');
			expect(resources.calls.slice(5)).toEqual([
				'project:1',
				'badge:1',
				'activity:1',
				'insights:1',
			]);
			expect(root.find('.transition-dashboard')).toBe(dashboard);
			expect(root.findAll('.transition-panel')).toEqual(panels);
			expect(dashboard.getAttribute('data-version')).toBe('0');
			expect(root.find('.transition-shell').textContent).toBe('shell-0');
			expect(root.findAll('.transition-pending')).toEqual([]);

			await act(() => {
				resources.settle('badge', 1);
				resources.settle('activity', 1);
				resources.settle('insights', 1);
				resources.settle('project', 1);
			});
			expect(resources.calls.slice(5)).toEqual([
				'project:1',
				'badge:1',
				'activity:1',
				'insights:1',
				'owner:1',
			]);
			expect(root.find('.transition-dashboard')).toBe(dashboard);
			expect(dashboard.getAttribute('data-version')).toBe('0');
			expect(root.find('.transition-owner').textContent).toBe('owner-v0');

			await act(() => resources.settle('owner', 1));
			expect(root.find('.transition-dashboard')).toBe(dashboard);
			expect(root.findAll('.transition-panel')).toEqual(panels);
			expect(dashboard.getAttribute('data-version')).toBe('1');
			expect(root.find('.transition-shell').textContent).toBe('shell-1');
			expect(root.find('.transition-owner').textContent).toBe('owner-v1');
			expect(root.findAll('.transition-panel').map((node) => node.textContent)).toEqual([
				'activity-v1',
				'insights-v1',
			]);
			expect(resources.calls).toEqual([
				'project:0',
				'badge:0',
				'activity:0',
				'insights:0',
				'owner:0',
				'project:1',
				'badge:1',
				'activity:1',
				'insights:1',
				'owner:1',
			]);
		} finally {
			root.unmount();
		}
	});

	it('starts separate requests for an independent root while another transition is pending', async () => {
		const client = loadCompiledFixtureSource(TRANSITION_PANELS_SOURCE, {
			id: 'independent-transition-roots.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const calls: string[] = [];
		const jobs = new Map<string, Deferred<string>>();
		let activeRoot = 'first';
		const load = (resource: string, version: number) => {
			const key = `${activeRoot}:${resource}:${version}`;
			const job = deferred<string>();
			calls.push(key);
			jobs.set(key, job);
			return job.promise;
		};
		const first = mount(client.TransitionPanels, { load, initialVersion: 0 });
		let second: ReturnType<typeof mount> | undefined;

		try {
			await act(() => {
				for (const resource of ['badge', 'activity', 'insights', 'project']) {
					jobs.get(`first:${resource}:0`)!.resolve(`${resource}-first-v0`);
				}
			});
			await act(() => jobs.get('first:owner:0')!.resolve('owner-first-v0'));
			first.click('.transition-bump');
			const start = calls.length;

			activeRoot = 'second';
			second = mount(client.TransitionPanels, { load, initialVersion: 1 });
			expect(calls.slice(start)).toEqual([
				'second:project:1',
				'second:badge:1',
				'second:activity:1',
				'second:insights:1',
			]);
			expect(second.find('.transition-pending').textContent).toBe('loading');
			expect(first.find('.transition-shell').textContent).toBe('shell-0');
		} finally {
			second?.unmount();
			first.unmount();
		}
	});

	it('does not reuse requests from a transition superseded by an urgent update', async () => {
		const client = loadCompiledFixtureSource(TRANSITION_PANELS_SOURCE, {
			id: 'superseded-transition-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		const root = mount(client.TransitionPanels, { load: resources.load });

		try {
			await act(() => {
				for (const resource of ['badge', 'activity', 'insights', 'project']) {
					resources.settle(resource, 0);
				}
			});
			await act(() => resources.settle('owner', 0));

			root.click('.transition-bump');
			expect(resources.calls.slice(5)).toEqual([
				'project:1',
				'badge:1',
				'activity:1',
				'insights:1',
			]);

			root.click('.transition-urgent');
			expect(resources.calls.slice(9)).toEqual([
				'project:2',
				'badge:2',
				'activity:2',
				'insights:2',
			]);
			expect(root.find('.transition-shell').textContent).toBe('shell-2');

			await act(() => {
				for (const resource of ['badge', 'activity', 'insights', 'project']) {
					resources.settle(resource, 1);
				}
			});
			expect(resources.calls).not.toContain('owner:1');
			expect(root.find('.transition-shell').textContent).toBe('shell-2');
			expect(root.find('.transition-owner').textContent).toBe('owner-v0');
			expect(root.findAll('.transition-panel').map((node) => node.textContent)).toEqual([
				'activity-v0',
				'insights-v0',
			]);
			expect((root.find('.transition-dashboard') as HTMLElement).style.display).toBe('none');
			expect(root.find('.transition-pending').textContent).toBe('loading');
			await act(() => {
				for (const resource of ['badge', 'activity', 'insights', 'project'])
					resources.settle(resource, 2);
			});
			await act(() => resources.settle('owner', 2));
			expect(root.findAll('.transition-pending')).toHaveLength(0);
			expect(root.find('.transition-dashboard').getAttribute('data-version')).toBe('2');
			expect(root.find('.transition-owner').textContent).toBe('owner-v2');
			expect(resources.calls).not.toContain('owner:1');
		} finally {
			root.unmount();
		}
	});

	it('starts every selected keyed child before any request resolves and adopts each request once', async () => {
		const client = loadCompiledFixtureSource(KEYED_PANELS_SOURCE, {
			id: 'independent-keyed-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		const root = mount(client.KeyedListHost, { load: resources.load, version: 0 });

		try {
			expect(resources.calls).toEqual(['project:0', 'activity:0', 'insights:0']);
			expect(root.find('.keyed-pending').textContent).toBe('loading');

			await act(() => {
				resources.settle('activity', 0);
				resources.settle('insights', 0);
				resources.settle('project', 0);
			});

			expect(root.find('.keyed-project').textContent).toBe('project-v0');
			expect(root.findAll('.keyed-panel').map((node) => node.textContent)).toEqual([
				'activity-v0',
				'insights-v0',
			]);
			expect(resources.calls).toEqual(['project:0', 'activity:0', 'insights:0']);
		} finally {
			root.unmount();
		}
	});

	it.each([
		{ arm: '@try', open: '@try {', close: '} @pending { <span>rows loading</span> }' },
		{ arm: '@if', open: '@if (props.enabled) {', close: '}' },
	])(
		'starts keyed children directly inside an $arm arm in the first wave',
		async ({ arm, open, close }) => {
			const source = `
			import { use } from 'octane';

			const PANELS = ['activity', 'insights'];

			function ProjectHeader(props) @{
				const value = use(props.load('project', props.version));
				<span>{value as string}</span>
			}

			function Panel(props) @{
				const value = use(props.load(props.id, props.version));
				<span class="directive-keyed-panel">{value as string}</span>
			}

			function Dashboard(props) @{
				<section>
					<ProjectHeader load={props.load} version={props.version} />
					${open}
						@for (const panel of PANELS; key panel) {
							<Panel id={panel} load={props.load} version={props.version} />
						}
					${close}
				</section>
			}

			export function App(props) @{
				<>
					@try {
						<Dashboard load={props.load} version={props.version} enabled={props.enabled} />
					} @pending {
						<span class="directive-keyed-pending">loading</span>
					}
				</>
			}
		`;
			const client = loadCompiledFixtureSource(source, {
				id: `direct-${arm.slice(1)}-keyed-panels.tsrx`,
				mode: 'client',
				compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
			});
			const resources = resourceFetcher();
			const root = mount(client.App, { load: resources.load, version: 0, enabled: true });

			try {
				expect(resources.calls).toEqual(['project:0', 'activity:0', 'insights:0']);
				expect(root.find('.directive-keyed-pending').textContent).toBe('loading');

				await act(() => {
					resources.settle('activity', 0);
					resources.settle('insights', 0);
					resources.settle('project', 0);
				});

				expect(root.findAll('.directive-keyed-panel').map((node) => node.textContent)).toEqual([
					'activity-v0',
					'insights-v0',
				]);
				expect(resources.calls).toEqual(['project:0', 'activity:0', 'insights:0']);

				if (arm === '@if') {
					root.update(client.App, { load: resources.load, version: 1, enabled: false });
					expect(resources.calls).toEqual(['project:0', 'activity:0', 'insights:0', 'project:1']);
				}
			} finally {
				root.unmount();
			}
		},
	);

	it('does not evaluate an effectful conditional guard before its keyed-list arm renders', async () => {
		const source = `
			import { use } from 'octane';
			const PANELS = ['activity', 'insights'];

			function ProjectHeader(props) @{
				const value = use(props.load('project'));
				<span>{value as string}</span>
			}

			function Panel(props) @{
				const value = use(props.load(props.id));
				<span class="keyed-panel">{value as string}</span>
			}

			function Dashboard(props) @{
				<section>
					<ProjectHeader load={props.load} />
					@if (props.observe()) {
						@for (const panel of PANELS; key panel) {
							<Panel id={panel} load={props.load} />
						}
					}
				</section>
			}

			export function KeyedListHost(props) @{
				<>
					@try {
						<Dashboard load={props.load} observe={props.observe} />
					} @pending {
						<span>loading</span>
					}
				</>
			}
		`;
		const client = loadCompiledFixtureSource(source, {
			id: 'effectful-conditional-keyed-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const project = deferred<string>();
		const observations: string[] = [];
		const requests: string[] = [];
		const root = mount(client.KeyedListHost, {
			version: 0,
			observe() {
				observations.push('observe');
				return true;
			},
			load(panel: string) {
				requests.push(panel);
				if (panel === 'project') return project.promise;
				const value = `${panel}-v0`;
				return Object.assign(Promise.resolve(value), { status: 'fulfilled' as const, value });
			},
		});

		try {
			expect(requests).toEqual(['project']);
			expect(observations).toEqual([]);
			await act(() => project.resolve('project-v0'));
			expect(observations).toEqual(['observe']);
			expect(requests).toEqual(['project', 'activity', 'insights']);
			expect(root.findAll('.keyed-panel').map((node) => node.textContent)).toEqual([
				'activity-v0',
				'insights-v0',
			]);
		} finally {
			root.unmount();
		}
	});

	it('starts every independent keyed child selected through an else-if chain', async () => {
		const source = `
			import { use } from 'octane';

			const PANELS = ['activity', 'insights', 'reports'];

			function ProjectHeader(props) @{
				const value = use(props.load('project', props.version));
				<span>{value as string}</span>
			}

			function Panel(props) @{
				const value = use(props.load(props.id, props.version));
				<span class="else-if-keyed-panel">{value as string}</span>
			}

			function Dashboard(props) @{
				<section>
					<ProjectHeader load={props.load} version={props.version} />
					@for (const panel of PANELS; key panel) {
						@if (panel === 'activity') {
							<Panel id="activity" load={props.load} version={props.version} />
						} @else if (panel === 'insights') {
							<Panel id="insights" load={props.load} version={props.version} />
						} @else {
							<Panel id="reports" load={props.load} version={props.version} />
						}
					}
				</section>
			}

			export function App(props) @{
				<>
					@try {
						<Dashboard load={props.load} version={props.version} />
					} @pending {
						<span class="else-if-keyed-pending">loading</span>
					}
				</>
			}
		`;
		const client = loadCompiledFixtureSource(source, {
			id: 'else-if-keyed-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		const root = mount(client.App, { load: resources.load, version: 0 });

		try {
			expect(resources.calls).toEqual(['project:0', 'activity:0', 'insights:0', 'reports:0']);
			expect(root.find('.else-if-keyed-pending').textContent).toBe('loading');

			await act(() => {
				resources.settle('activity', 0);
				resources.settle('insights', 0);
				resources.settle('reports', 0);
				resources.settle('project', 0);
			});

			expect(root.findAll('.else-if-keyed-panel').map((node) => node.textContent)).toEqual([
				'activity-v0',
				'insights-v0',
				'reports-v0',
			]);
			expect(resources.calls).toEqual(['project:0', 'activity:0', 'insights:0', 'reports:0']);
		} finally {
			root.unmount();
		}
	});

	it('starts each distinct request before a list-first suspension without multiplying existing replays', async () => {
		const source = KEYED_PANELS_SOURCE.replace(
			'<ProjectHeader load={props.load} version={props.version} />',
			'',
		);
		const client = loadCompiledFixtureSource(source, {
			id: 'list-first-independent-keyed-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		const started = new Set<string>();
		const root = mount(client.KeyedListHost, {
			version: 0,
			load(panel: string, version: number) {
				started.add(`${panel}:${version}`);
				return resources.load(panel, version);
			},
		});

		try {
			expect([...started]).toEqual(['activity:0', 'insights:0']);

			await act(() => {
				resources.settle('activity', 0);
				resources.settle('insights', 0);
			});

			expect(root.findAll('.keyed-panel').map((node) => node.textContent)).toEqual([
				'activity-v0',
				'insights-v0',
			]);
			expect([...started]).toEqual(['activity:0', 'insights:0']);
			expect(resources.calls.length).toBeLessThanOrEqual(5);
		} finally {
			root.unmount();
		}
	});

	it('does not start keyed requests whose arguments depend on an unresolved parent', async () => {
		const source = `
			import { use } from 'octane';

			const PANELS = ['activity', 'insights'];

			function Panel(props) @{
				const value = use(props.load(props.id, props.version));
				<span class="dependent-keyed-panel">{value as string}</span>
			}

			function Dashboard(props) @{
				const owner = use(props.load('owner', props.version));
				<section>
					@for (const panel of PANELS; key panel) {
						<Panel id={owner + '-' + panel} load={props.load} version={props.version} />
					}
				</section>
			}

			export function App(props) @{
				<>
					@try {
						<Dashboard load={props.load} version={props.version} />
					} @pending {
						<span class="dependent-keyed-pending">loading</span>
					}
				</>
			}
		`;
		const client = loadCompiledFixtureSource(source, {
			id: 'dependent-keyed-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		const root = mount(client.App, { load: resources.load, version: 0 });

		try {
			expect(resources.calls).toEqual(['owner:0']);
			expect(root.find('.dependent-keyed-pending').textContent).toBe('loading');

			await act(() => resources.settle('owner', 0));

			expect(resources.calls).toContain('owner-v0-activity:0');
			expect(resources.calls).not.toContain('undefined-activity:0');
		} finally {
			root.unmount();
		}
	});

	it('does not inspect an unknown iterable while an earlier sibling is suspended', async () => {
		const source = `
			import { use } from 'octane';

			function Gate(props) @{
				const value = use(props.load('gate', props.version));
				<span>{value as string}</span>
			}

			function Panel(props) @{
				const value = use(props.load(props.id, props.version));
				<span class="unknown-keyed-panel">{value as string}</span>
			}

			function Dashboard(props) @{
				<section>
					<Gate load={props.load} version={props.version} />
					@for (const panel of props.panels; key panel) {
						<Panel id={panel} load={props.load} version={props.version} />
					}
				</section>
			}

			export function App(props) @{
				<>
					@try {
						<Dashboard panels={props.panels} load={props.load} version={props.version} />
					} @pending {
						<span class="unknown-keyed-pending">loading</span>
					}
				</>
			}
		`;
		const client = loadCompiledFixtureSource(source, {
			id: 'unknown-keyed-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		const reads: string[] = [];
		const panels = new Proxy(['activity', 'insights'], {
			get(target, property, receiver) {
				reads.push(String(property));
				return Reflect.get(target, property, receiver);
			},
			getOwnPropertyDescriptor(target, property) {
				reads.push(`descriptor:${String(property)}`);
				return Reflect.getOwnPropertyDescriptor(target, property);
			},
		});
		const root = mount(client.App, { panels, load: resources.load, version: 0 });

		try {
			expect(resources.calls).toEqual(['gate:0']);
			expect(reads).toEqual([]);

			await act(() => resources.settle('gate', 0));

			expect(reads).toContain('0');
			expect(resources.calls).toContain('activity:0');
		} finally {
			root.unmount();
		}
	});

	it('does not evaluate effectful keyed-child props before the list actually mounts', async () => {
		const source = KEYED_PANELS_SOURCE.replace(
			'<ActivityPanel load={props.load} version={props.version} />',
			"<ActivityPanel load={props.load} version={props.version} token={props.observe('activity')} />",
		)
			.replace(
				'<InsightsPanel load={props.load} version={props.version} />',
				"<InsightsPanel load={props.load} version={props.version} token={props.observe('insights')} />",
			)
			.replace(
				'<Dashboard load={props.load} version={props.version} />',
				'<Dashboard load={props.load} version={props.version} observe={props.observe} />',
			);
		const client = loadCompiledFixtureSource(source, {
			id: 'effectful-keyed-panel-props.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const project = deferred<string>();
		const observations: string[] = [];
		const root = mount(client.KeyedListHost, {
			version: 0,
			observe(panel: string) {
				observations.push(panel);
				return panel;
			},
			load(panel: string) {
				if (panel === 'project') return project.promise;
				const value = `${panel}-v0`;
				return Object.assign(Promise.resolve(value), { status: 'fulfilled' as const, value });
			},
		});

		try {
			expect(observations).toEqual([]);
			await act(() => project.resolve('project-v0'));
			expect(observations).toEqual(['activity', 'insights']);
			expect(root.findAll('.keyed-panel').map((node) => node.textContent)).toEqual([
				'activity-v0',
				'insights-v0',
			]);
		} finally {
			root.unmount();
		}
	});

	it.each([
		{
			name: 'directly mutated',
			declarations:
				"const PANELS = ['activity', 'insights']; export function changePanels() { PANELS[1] = 'replacement'; }",
		},
		{
			name: 'escaped through an alias',
			declarations:
				"const PANELS = ['activity', 'insights']; const alias = PANELS; export function changePanels() { alias[1] = 'replacement'; }",
		},
		{
			name: 'mutated through direct evaluation',
			declarations:
				"const PANELS = ['activity', 'insights']; export function changePanels() { eval(\"PANELS[1] = 'replacement'\"); }",
		},
	])('observes the current contents of a list $name', async ({ name, declarations }) => {
		const source = `
			import { use } from 'octane';
			${declarations}

			function Panel(props) @{
				const value = use(props.load(props.id, props.version));
				<span class="mutable-keyed-panel">{value as string}</span>
			}

			function Dashboard(props) @{
				<section>
					@for (const panel of PANELS; key panel) {
						<Panel id={panel} load={props.load} version={props.version} />
					}
				</section>
			}

			export function App(props) @{
				<>
					@try {
						<Dashboard load={props.load} version={props.version} />
					} @pending {
						<span>loading</span>
					}
				</>
			}
		`;
		const client = loadCompiledFixtureSource(source, {
			id: `mutable-keyed-panels-${name.replace(/\W+/g, '-')}.tsrx`,
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		client.changePanels();
		const root = mount(client.App, { load: resources.load, version: 0 });

		try {
			// Every row's request starts in the list's first render, from the list's
			// current contents, never from its declared ones.
			expect(resources.calls).toEqual(['activity:0', 'replacement:0']);
			await act(() => resources.settle('activity', 0));
			await act(() => resources.settle('replacement', 0));
			expect(resources.calls).not.toContain('insights:0');
			expect(root.findAll('.mutable-keyed-panel').map((node) => node.textContent)).toEqual([
				'activity-v0',
				'replacement-v0',
			]);
		} finally {
			root.unmount();
		}
	});

	it('runs each keyed row and its key once, in order, without speculating on them', () => {
		const source = `
			import { use } from 'octane';

			const PANELS = ['activity', 'insights'];
			let recordKey;
			export function setKeyRecorder(recorder) { recordKey = recorder; }

			function Panel(props) @{
				const value = use(props.load(props.id, props.version));
				<span>{value as string}</span>
			}

			function Dashboard(props) @{
				<section>
					@for (const panel of PANELS; key recordKey(panel)) {
						<Panel id={panel} load={props.load} version={props.version} />
					}
				</section>
			}

			export function App(props) @{
				<>
					@try {
						<Dashboard load={props.load} version={props.version} />
					} @pending {
						<span>loading</span>
					}
				</>
			}
		`;
		const client = loadCompiledFixtureSource(source, {
			id: 'observable-keyed-panel-keys.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const events: string[] = [];
		const resources = resourceFetcher();
		client.setKeyRecorder((panel: string) => {
			events.push(`key:${panel}`);
			return panel;
		});
		const root = mount(client.App, {
			version: 0,
			load(panel: string, version: number) {
				events.push(`load:${panel}`);
				return resources.load(panel, version);
			},
		});

		try {
			// The list renders its rows after the first one suspends, so each row's
			// request starts now. Nothing evaluates a key or a row ahead of the list.
			expect(events).toEqual(['key:activity', 'load:activity', 'key:insights', 'load:insights']);
		} finally {
			root.unmount();
		}
	});

	it('preserves context, effects, and host refs without exposing them during speculation', async () => {
		const source = `
			import { createContext, use, useContext, useEffect } from 'octane';

			const Theme = createContext('default');
			const PANELS = ['activity', 'insights'];

			function Panel(props) @{
				const value = use(props.load(props.id, props.version));
				const theme = useContext(Theme);
				useEffect(() => {
					props.onEffect('mount:' + props.id);
					return () => props.onEffect('cleanup:' + props.id);
				}, []);
				<span class="context-keyed-panel" ref={props.capture}>{theme + ':' + value as string}</span>
			}

			function Dashboard(props) @{
				<section>
					@for (const panel of PANELS; key panel) {
						<Panel
							id={panel}
							load={props.load}
							version={props.version}
							capture={props.capture}
							onEffect={props.onEffect}
						/>
					}
				</section>
			}

			export function App(props) @{
				<Theme value={props.theme}>
					@try {
						<Dashboard
							load={props.load}
							version={props.version}
							capture={props.capture}
							onEffect={props.onEffect}
						/>
					} @pending {
						<span class="context-keyed-pending">loading</span>
					}
				</Theme>
			}
		`;
		const client = loadCompiledFixtureSource(source, {
			id: 'context-keyed-panels.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const resources = resourceFetcher();
		const effects: string[] = [];
		const attachments: (Element | null)[] = [];
		const root = mount(client.App, {
			load: resources.load,
			version: 0,
			theme: 'ocean',
			capture: (node: Element | null) => attachments.push(node),
			onEffect: (effect: string) => effects.push(effect),
		});

		try {
			expect(resources.calls).toEqual(['activity:0', 'insights:0']);
			expect(attachments).toEqual([]);
			expect(effects).toEqual([]);

			await act(() => {
				resources.settle('activity', 0);
				resources.settle('insights', 0);
			});
			flushEffects();

			const panels = root.findAll('.context-keyed-panel');
			expect(panels.map((node) => node.textContent)).toEqual([
				'ocean:activity-v0',
				'ocean:insights-v0',
			]);
			expect(attachments).toEqual(panels);
			expect(effects).toEqual(['mount:activity', 'mount:insights']);
		} finally {
			root.unmount();
			flushEffects();
		}

		expect(attachments).toEqual([expect.any(Element), expect.any(Element), null, null]);
		expect(effects).toEqual([
			'mount:activity',
			'mount:insights',
			'cleanup:activity',
			'cleanup:insights',
		]);
	});

	it('adopts server-rendered keyed children without starting client requests', async () => {
		const id = 'hydrated-independent-keyed-panels.tsrx';
		const server = loadCompiledFixtureSource(KEYED_PANELS_SOURCE, {
			id,
			mode: 'server',
			compileOptions: { hmr: false, dev: false },
		});
		const client = loadCompiledFixtureSource(KEYED_PANELS_SOURCE, {
			id,
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const rendered = await prerender(server.KeyedListHost, {
			version: 0,
			load: (panel: string, version: number) => Promise.resolve(`${panel}-v${version}`),
		});
		const container = document.createElement('div');
		container.innerHTML = rendered.html;
		document.body.appendChild(container);
		const serverNodes = Array.from(container.querySelectorAll('.keyed-panel'));
		const calls: string[] = [];
		let root: ReturnType<typeof hydrateRoot> | undefined;

		try {
			root = hydrateRoot(container, client.KeyedListHost, {
				version: 0,
				load: (panel: string) => {
					calls.push(panel);
					return Promise.resolve(`client-${panel}`);
				},
			});
			flushSync(() => {});

			expect(Array.from(container.querySelectorAll('.keyed-panel'))).toEqual(serverNodes);
			expect(serverNodes.map((node) => node.textContent)).toEqual(['activity-v0', 'insights-v0']);
			expect(calls).toEqual([]);
		} finally {
			root?.unmount();
			container.remove();
		}
	});
});

describe('parallel use() — fetch-tree warming (nested chain)', () => {
	it('starts EVERY level of a nested chain in the first attempt', async () => {
		const f = chainFetcher();
		const r = mount(ChainHost, { version: 0, max: 3, fetch: f.fetch });
		// The benchmark assertion: level 0 mounts and suspends, and the warm
		// walk has already started levels 1 and 2 — no per-level rounds.
		expect(f.calls).toEqual(['0:0', '1:0', '2:0']);
		expect(r.find('.fallback').textContent).toBe('chain-loading');

		await act(() => f.settle(0, 0));
		await act(() => f.settle(1, 0));
		await act(() => f.settle(2, 0));
		expect(r.findAll('.val').map((el: Element) => el.textContent)).toEqual([
			'v0-L0',
			'v0-L1',
			'v0-L2',
		]);
		// Warm entries were ADOPTED by the real mounts — one fetch per key,
		// never a duplicate.
		expect(f.calls).toEqual(['0:0', '1:0', '2:0']);
		r.unmount();
	});

	it('an update refetches the whole chain in parallel (and adoption prevents double fetches)', async () => {
		const f = chainFetcher();
		const r = mount(ChainHost, { version: 0, max: 3, fetch: f.fetch });
		await act(() => f.settle(0, 0));
		await act(() => f.settle(1, 0));
		await act(() => f.settle(2, 0));
		expect(f.calls).toEqual(['0:0', '1:0', '2:0']);

		r.update(ChainHost, { version: 1, max: 3, fetch: f.fetch });
		// All three v1 fetches started before ANY of them resolved — the
		// update round-trips at max(latency), not sum(latency).
		expect(f.calls.slice(3)).toEqual(['0:1', '1:1', '2:1']);

		await act(() => f.settle(0, 1));
		await act(() => f.settle(1, 1));
		await act(() => f.settle(2, 1));
		expect(r.findAll('.val').map((el: Element) => el.textContent)).toEqual([
			'v1-L0',
			'v1-L1',
			'v1-L2',
		]);
		expect(f.calls).toHaveLength(6); // adoption — no re-fetch on the resume renders
		r.unmount();
	});
});

const REBOUND_OWN_SOURCE = `
			import { use, useLayoutEffect } from 'octane';

			function Detail(props) @{
				const value = use(props.load(props.name, props.version));
				useLayoutEffect(() => {
					props.onMount(props.name);
					return () => props.onCleanup(props.name);
				}, []);
				<span class="rebound-own-detail">{value as string}</span>
			}

			export function Branches(props) @{
				props = { ...props, version: props.version + 1 };
				const own = use(props.load('own', props.version));
				<section>
					<span class="rebound-own-value">{own as string}</span>
					<Detail name="left" load={props.load} version={props.version} onMount={props.onMount} onCleanup={props.onCleanup} />
					<Detail name="right" load={props.load} version={props.version} onMount={props.onMount} onCleanup={props.onCleanup} />
				</section>
			}

			export function App(props) @{
				const Content = props.content;
				<>
					@try {
						<Content load={props.load} version={props.version} onMount={props.onMount} onCleanup={props.onCleanup} />
					} @pending {
						<span class="rebound-own-pending">loading</span>
					}
				</>
			}
		`;

describe('parallel use() — child plans across render attempts', () => {
	it('starts independent children after a fulfilled own request with rebound props', async () => {
		const client = loadCompiledFixtureSource(REBOUND_OWN_SOURCE, {
			id: 'child-plan-rebound-own-request.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const calls: string[] = [];
		const jobs = new Map<string, Deferred<string>>();
		const activeEffects = new Map<string, number>();
		const load = (name: string, version: number): Promise<string> => {
			const key = `${name}:${version}`;
			calls.push(key);
			if (name === 'own') {
				// The own request is already available, so only descendant suspension
				// can start the independent child requests in this render.
				const value = `own-v${version}`;
				return Object.assign(Promise.resolve(value), { status: 'fulfilled', value });
			}
			const job = deferred<string>();
			jobs.set(key, job);
			return job.promise;
		};
		const onMount = (name: string) => {
			activeEffects.set(name, (activeEffects.get(name) ?? 0) + 1);
		};
		const onCleanup = (name: string) => {
			activeEffects.set(name, (activeEffects.get(name) ?? 0) - 1);
		};
		const root = mount(client.App, {
			content: client.Branches,
			load,
			version: 0,
			onMount,
			onCleanup,
		});
		try {
			expect([...calls].sort()).toEqual(['left:1', 'own:1', 'right:1']);
			expect(root.find('.rebound-own-pending').textContent).toBe('loading');
			await act(() => jobs.get('right:1')!.resolve('right-v1'));
			expect(root.find('.rebound-own-pending').textContent).toBe('loading');
			expect([...calls].sort()).toEqual(['left:1', 'own:1', 'right:1']);
			await act(() => jobs.get('left:1')!.resolve('left-v1'));
			expect(root.find('.rebound-own-value').textContent).toBe('own-v1');
			expect(root.findAll('.rebound-own-detail').map((node) => node.textContent)).toEqual([
				'left-v1',
				'right-v1',
			]);
			expect([...calls].sort()).toEqual(['left:1', 'own:1', 'right:1']);
			expect(Object.fromEntries(activeEffects)).toEqual({ left: 1, right: 1 });

			root.update(client.App, { content: client.Branches, load, version: 2, onMount, onCleanup });
			expect(calls.slice(3).sort()).toEqual(['left:3', 'own:3', 'right:3']);
			await act(() => {
				jobs.get('left:3')!.resolve('left-v3');
				jobs.get('right:3')!.resolve('right-v3');
			});
			expect(root.find('.rebound-own-value').textContent).toBe('own-v3');
			expect(root.findAll('.rebound-own-detail').map((node) => node.textContent)).toEqual([
				'left-v3',
				'right-v3',
			]);
			expect(calls).toHaveLength(6);
			expect(Object.fromEntries(activeEffects)).toEqual({ left: 1, right: 1 });
		} finally {
			root.unmount();
		}
		expect(Object.fromEntries(activeEffects)).toEqual({ left: 0, right: 0 });
	});

	it('starts independent children on an update after adopting server content', async () => {
		const id = 'hydrated-child-plan-rebound-own-request.tsrx';
		const server = loadCompiledFixtureSource(REBOUND_OWN_SOURCE, {
			id,
			mode: 'server',
			compileOptions: { hmr: false, dev: false },
		});
		const client = loadCompiledFixtureSource(REBOUND_OWN_SOURCE, {
			id,
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
		});
		const noop = () => {};
		const rendered = await prerender(server.Branches, {
			load: (name: string, version: number) => Promise.resolve(`${name}-v${version}`),
			version: 0,
			onMount: noop,
			onCleanup: noop,
		});
		const container = document.createElement('div');
		container.innerHTML = rendered.html;
		document.body.appendChild(container);
		const own = container.querySelector('.rebound-own-value');
		const details = Array.from(container.querySelectorAll('.rebound-own-detail'));
		const calls: string[] = [];
		const jobs = new Map<string, Deferred<string>>();
		const load = (name: string, version: number): Promise<string> => {
			const key = `${name}:${version}`;
			calls.push(key);
			if (name === 'own') {
				const value = `own-v${version}`;
				return Object.assign(Promise.resolve(value), { status: 'fulfilled', value });
			}
			let job = jobs.get(key);
			if (job === undefined) {
				job = deferred<string>();
				jobs.set(key, job);
			}
			return job.promise;
		};
		let root: ReturnType<typeof hydrateRoot> | undefined;
		try {
			root = hydrateRoot(container, client.Branches, {
				load,
				version: 0,
				onMount: noop,
				onCleanup: noop,
			});
			flushSync(() => {});
			expect(calls).toEqual([]);
			expect(own?.textContent).toBe('own-v1');
			expect(details.map((node) => node.textContent)).toEqual(['left-v1', 'right-v1']);
			expect(container.querySelector('.rebound-own-value')).toBe(own);
			expect(Array.from(container.querySelectorAll('.rebound-own-detail'))).toEqual(details);

			flushSync(() =>
				root!.render(client.Branches, {
					load,
					version: 2,
					onMount: noop,
					onCleanup: noop,
				}),
			);
			// Both independent descendants must start before either pending
			// promise settles, even though the own read is already fulfilled.
			expect([...calls].sort()).toEqual(['left:3', 'own:3', 'right:3']);
			expect(own?.textContent).toBe('own-v1');
			await act(() => jobs.get('right:3')!.resolve('right-v3'));
			expect(own?.textContent).toBe('own-v1');
			await act(() => jobs.get('left:3')!.resolve('left-v3'));
			expect(container.querySelector('.rebound-own-value')?.textContent).toBe('own-v3');
			expect(
				Array.from(container.querySelectorAll('.rebound-own-detail')).map(
					(node) => node.textContent,
				),
			).toEqual(['left-v3', 'right-v3']);
			expect([...calls].sort()).toEqual(['left:3', 'own:3', 'right:3']);
		} finally {
			root?.unmount();
			container.remove();
		}
	});

	it('starts eight independent descendants before a blocking sibling resolves, again on update', async () => {
		const children = Array.from({ length: 8 }, (_, index) => `detail-${index}`);
		const source = `
			import { use } from 'octane';

			function Gate(props) @{
				const value = use(props.gate);
				<span class="plan-gate">{value as string}</span>
			}

			function Detail(props) @{
				const value = use(props.load(props.name, props.version));
				<span class="plan-detail">{value as string}</span>
			}

			export function Branches(props) @{
				<main>
					<Gate gate={props.gate} />
					${children
						.map((name) => `<Detail name="${name}" load={props.load} version={props.version} />`)
						.join('\n')}
				</main>
			}
		`;
		const client = loadCompiledFixtureSource(source, {
			id: 'child-plan-eight-descendants.tsrx',
			mode: 'client',
			compileOptions: { hmr: false, dev: false },
		});
		const calls: string[] = [];
		const jobs = new Map<string, Deferred<string>>();
		const load = (name: string, version: number) => {
			const key = `${name}:${version}`;
			calls.push(key);
			const job = deferred<string>();
			jobs.set(key, job);
			return job.promise;
		};
		const gate = deferred<string>();
		const root = mount(client.Branches, { gate: gate.promise, load, version: 0 });
		try {
			const firstWave = children.map((name) => `${name}:0`);
			expect(calls).toEqual(firstWave);
			await act(() => {
				gate.resolve('ready');
				for (const key of firstWave) jobs.get(key)!.resolve(key);
			});
			expect(root.findAll('.plan-detail').map((node) => node.textContent)).toEqual(firstWave);
			expect(calls).toEqual(firstWave);

			const nextGate = deferred<string>();
			root.update(client.Branches, { gate: nextGate.promise, load, version: 1 });
			const secondWave = children.map((name) => `${name}:1`);
			expect(calls).toEqual([...firstWave, ...secondWave]);
			await act(() => {
				nextGate.resolve('ready');
				for (const key of secondWave) jobs.get(key)!.resolve(key);
			});
			expect(root.findAll('.plan-detail').map((node) => node.textContent)).toEqual(secondWave);
			expect(calls).toEqual([...firstWave, ...secondWave]);
		} finally {
			root.unmount();
		}
	});

	it.each([
		['typed direct eval', "(eval as any)('Branches = Other');"],
		['asserted array assignment', '[Branches!] = [Other];'],
		['asserted object assignment', '({ value: Branches! } = { value: Other });'],
	] as const)(
		'warms a saved component after %s reassigns its module binding',
		async (_label, reassign) => {
			const source = `
			import { use } from 'octane';
			export const Saved = Branches;
			function Gate(props) @{
				const value = use(props.gate);
				<span>{value as string}</span>
			}
			function Detail(props) @{
				const value = use(props.load(props.name));
				<span class="saved-plan-detail">{value as string}</span>
			}
			function Other(props) @{
				<main><Gate gate={props.gate} /><Detail load={props.load} name="other" /></main>
			}
			function Branches(props) @{
				<main><Gate gate={props.gate} /><Detail load={props.load} name="original" /></main>
			}
			${reassign}
		`;
			const client = loadCompiledFixtureSource(source, {
				id: 'child-plan-saved-binding.tsrx',
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			});
			const gate = deferred<string>();
			const detail = deferred<string>();
			const calls: string[] = [];
			const load = (name: string) => {
				calls.push(name);
				return detail.promise;
			};
			const root = mount(client.Saved, { gate: gate.promise, load });
			try {
				expect(calls).toEqual(['original']);
				await act(() => {
					gate.resolve('ready');
					detail.resolve('original result');
				});
				expect(root.find('.saved-plan-detail').textContent).toBe('original result');
				expect(calls).toEqual(['original']);
			} finally {
				root.unmount();
			}
		},
	);

	it.each([
		[
			'reassigned props object',
			`function Branches(props) @{
				props = { ...props, version: props.version + 1 };
				<main><Gate gate={props.gate} /><Detail load={props.load} version={props.version} /></main>
			}`,
		],
		[
			'reassigned asserted props object',
			`function Branches(props) @{
				[props!] = [{ ...props, version: props.version + 1 }];
				<main><Gate gate={props.gate} /><Detail load={props.load} version={props.version} /></main>
			}`,
		],
		[
			'reassigned destructured parameter',
			`function Branches({ gate, load, version }) @{
				version = version + 1;
				<main><Gate gate={gate} /><Detail load={load} version={version} /></main>
			}`,
		],
	] as const)(
		'uses the current values after a %s before warming children',
		async (description, body) => {
			const source = `
			import { use } from 'octane';
			function Gate(props) @{
				const value = use(props.gate);
				<span class="rebound-plan-gate">{value as string}</span>
			}
			function Detail(props) @{
				const value = use(props.load('detail', props.version));
				<span class="rebound-plan-detail">{value as string}</span>
			}
			export ${body}
		`;
			const client = loadCompiledFixtureSource(source, {
				id: `child-plan-${description.replace(/\W+/g, '-')}.tsrx`,
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			});
			const gate = deferred<string>();
			const detail = deferred<string>();
			const calls: number[] = [];
			const load = (_key: string, version: number) => {
				calls.push(version);
				return detail.promise;
			};
			const root = mount(client.Branches, { gate: gate.promise, load, version: 0 });
			try {
				expect(calls).toEqual([1]);
				await act(() => {
					gate.resolve('ready');
					detail.resolve('detail-v1');
				});
				expect(root.find('.rebound-plan-detail').textContent).toBe('detail-v1');
				expect(calls).toEqual([1]);
			} finally {
				root.unmount();
			}
		},
	);
});

describe('parallel use() — directives in JSX setup values', () => {
	it('starts each creation once and reuses it across the suspense replay', async () => {
		const calls: string[] = [];
		const jobs = new Map<string, Deferred<string>>();
		const load = (key: string) => {
			calls.push(key);
			const job = deferred<string>();
			jobs.set(key, job);
			return job.promise;
		};
		const result = mount(SetupValueParallelHost, { load });

		expect(calls).toEqual(['a', 'b']);
		expect(result.find('.setup-value-fallback').textContent).toBe('loading');

		await act(() => {
			jobs.get('a')!.resolve('A');
			jobs.get('b')!.resolve('B');
		});
		expect(result.find('.setup-value-result').textContent).toBe('A|B');
		expect(calls).toEqual(['a', 'b']);
		result.unmount();
	});
});

describe('parallel use() — true data dependencies stay sequential', () => {
	it('a creation reading an earlier use() result starts only after it resolves', async () => {
		let bArg: string | null = null;
		const da = deferred<string>();
		const db = deferred<string>();
		let bCalls = 0;
		const fetchA = () => da.promise;
		const fetchB = (a: string) => {
			bCalls++;
			bArg = a;
			return db.promise;
		};
		const r = mount(DependentChain, { fetchA, fetchB });
		expect(bCalls).toBe(0); // second stratum NOT speculatively started
		expect(r.find('.fallback').textContent).toBe('dep-loading');

		await act(() => da.resolve('A'));
		expect(bCalls).toBe(1);
		expect(bArg).toBe('A'); // real value, not a placeholder
		expect(r.find('.fallback').textContent).toBe('dep-loading');

		await act(() => db.resolve('B'));
		expect(r.find('.dep').textContent).toBe('A/B');
		r.unmount();
	});
});

describe('parallel use() — batched rejection routing', () => {
	it('first-in-order rejection reaches @catch', async () => {
		const da = deferred<string>();
		const db = deferred<string>();
		const r = mount(BatchCatch, { a: da.promise, b: db.promise });
		expect(r.find('.fallback').textContent).toBe('w');

		await act(() => da.reject(new Error('boom-a')));
		expect(r.find('.err').textContent).toBe('caught:boom-a');
		r.unmount();
	});

	it('later-in-order rejection while the earlier is pending still lands in @catch', async () => {
		const da = deferred<string>();
		const db = deferred<string>();
		const r = mount(BatchCatch, { a: da.promise, b: db.promise });

		// b rejects first: the batch wakes, the replay re-suspends on a (still
		// pending) — correct arm, one extra cycle on the error path.
		await act(() => db.reject(new Error('boom-b')));
		expect(r.find('.fallback').textContent).toBe('w');

		await act(() => da.resolve('A'));
		expect(r.find('.err').textContent).toBe('caught:boom-b');
		r.unmount();
	});
});

describe('parallel use() — conditional setup arms', () => {
	const fulfilled = (value: string): Promise<string> =>
		({ then: () => {}, status: 'fulfilled', value }) as unknown as Promise<string>;

	it('supports a direct use() in an else-if arm', () => {
		const calls: string[] = [];
		const r = mount(ElseIfDirectUse, {
			mode: 'b',
			load: (key: string) => {
				calls.push(key);
				return fulfilled(key);
			},
		});
		expect(r.find('.else-if-use').textContent).toBe('mode=b');
		expect(calls).toEqual(['b']);
		r.unmount();
	});

	it('supports a direct use() in a braceless conditional arm', () => {
		const calls: string[] = [];
		const r = mount(BracelessDirectUse, {
			active: true,
			load: (key: string) => {
				calls.push(key);
				return fulfilled(key);
			},
		});
		expect(r.find('.braceless-use').textContent).toBe('active=true');
		expect(calls).toEqual(['braceless']);
		r.unmount();
	});

	it('supports a direct use() in nested braceless conditional arms', () => {
		const calls: string[] = [];
		const r = mount(NestedIfDirectUse, {
			inner: true,
			outer: true,
			load: (key: string) => {
				calls.push(key);
				return fulfilled(key);
			},
		});
		expect(r.find('.nested-if-use').textContent).toBe('active=true');
		expect(calls).toEqual(['nested']);
		r.unmount();
	});

	it('warms only the selected conditional arm', () => {
		const gate = deferred<string>();
		const calls: string[] = [];
		const r = mount(ConditionalDirectUseWarmHost, {
			gate: gate.promise,
			mode: 'b',
			load: (key: string) => {
				calls.push(key);
				return new Promise<string>(() => {});
			},
		});
		expect(r.find('.conditional-warm-fallback').textContent).toBe('loading');
		// Warming must honor the same branch guards as the real child render.
		expect(calls).toEqual(['b']);
		r.unmount();
	});
});

describe('parallel use() — warm exclusion for suspended-data props', () => {
	it('a child whose props read the suspended value is not prefetched', async () => {
		const da = deferred<{ id: string }>();
		const dLeaf = deferred<string>();
		let leafCalls: string[] = [];
		const fetchA = () => da.promise;
		const fetchLeaf = (id: string) => {
			leafCalls.push(id);
			return dLeaf.promise;
		};
		const r = mount(GatedHost, { fetchA, fetchLeaf });
		expect(leafCalls).toEqual([]); // data-dependent — correctly NOT warmed

		await act(() => da.resolve({ id: 'the-id' }));
		expect(leafCalls).toEqual(['the-id']);

		await act(() => dLeaf.resolve('leaf!'));
		expect(r.find('.leaf').textContent).toBe('leaf!');
		r.unmount();
	});
});

describe('parallel use() — imported data hooks', () => {
	it('starts independent reads in a custom hook before either one settles', async () => {
		const resources = resourceFetcher();
		const r = mount(ImportedHookHost, { load: resources.load, version: 0 });

		expect([...resources.calls].sort()).toEqual(['project:0', 'viewer:0']);
		expect(r.find('.fallback').textContent).toBe('pair-loading');

		await act(() => resources.settle('project', 0));
		expect(r.find('.fallback').textContent).toBe('pair-loading');
		await act(() => resources.settle('viewer', 0));

		expect(r.find('.project').textContent).toBe('project-v0');
		expect(r.find('.viewer').textContent).toBe('viewer-v0');
		expect([...resources.calls].sort()).toEqual(['project:0', 'viewer:0']);
		r.unmount();
	});

	it('keeps two calls to the same imported hook in disjoint memo slots', async () => {
		const resources = resourceFetcher();
		const r = mount(ImportedHookTwiceHost, { load: resources.load, version: 0 });

		// Each hook call batches its own pair. The first call suspends before the
		// second is reached, but replay must give the second call distinct memo cells.
		expect([...resources.calls].sort()).toEqual(['project:0', 'viewer:0']);
		await act(() => resources.settle('project', 0));
		await act(() => resources.settle('viewer', 0));
		expect(r.find('.imported-pair-twice').textContent).toBe(
			'project-v0|viewer-v0|project-v0|viewer-v0',
		);
		expect([...resources.calls].sort()).toEqual(['project:0', 'project:0', 'viewer:0', 'viewer:0']);
		r.unmount();
	});

	it('keeps a true dependency inside an imported custom hook sequential', async () => {
		const project = deferred<{ ownerId: string }>();
		const owner = deferred<string>();
		let projectCalls = 0;
		const ownerArgs: string[] = [];
		const r = mount(ImportedDependentHookHost, {
			loadProject: () => {
				projectCalls++;
				return project.promise;
			},
			loadOwner: (ownerId: string) => {
				ownerArgs.push(ownerId);
				return owner.promise;
			},
		});

		expect(projectCalls).toBe(1);
		expect(ownerArgs).toEqual([]);
		expect(r.find('.fallback').textContent).toBe('dependent-loading');

		await act(() => project.resolve({ ownerId: 'owner-7' }));
		expect(projectCalls).toBe(1);
		expect(ownerArgs).toEqual(['owner-7']);
		expect(r.find('.fallback').textContent).toBe('dependent-loading');

		await act(() => owner.resolve('Ada'));
		expect(r.find('.imported-dependent').textContent).toBe('owner-7/Ada');
		expect(projectCalls).toBe(1);
		expect(ownerArgs).toEqual(['owner-7']);
		r.unmount();
	});

	it('tracks an outer callback capture across a block-local shadow and label', async () => {
		const resources = resourceFetcher();
		const r = mount(ImportedCapturedHookHost, { load: resources.load, version: 0 });

		expect(resources.calls).toContain('captured:0');
		await act(() => resources.settle('captured', 0));
		expect(r.find('.imported-captured').textContent).toBe('captured-v0');

		r.update(ImportedCapturedHookHost, { load: resources.load, version: 1 });
		expect(resources.calls).toContain('captured:1');
		await act(() => resources.settle('captured', 1));
		expect(r.find('.imported-captured').textContent).toBe('captured-v1');
		r.unmount();
	});
});

describe('parallel use() — adjacent async component trees', () => {
	it('retains pending requests while independent roots render and warm newer work', async () => {
		const firstResources = freshResourceFetcher();
		const secondResources = freshResourceFetcher();
		const first = mount(IndependentWarmRoot, {
			content: AdjacentPanelsHost,
			load: firstResources.load,
			version: 0,
		});
		let serial = 0;
		const create = (version: number) => ({ label: `memo-v${version}-${++serial}` });
		const ordinary = mount(OrdinaryMemoRoot, { create, version: 0 });
		const second = mount(IndependentWarmRoot, {
			content: AdjacentPanelsHost,
			load: secondResources.load,
			version: 1,
		});
		try {
			const memoNode = ordinary.find('.ordinary-memo-value');
			expect(memoNode.textContent).toBe('memo-v0-1');
			ordinary.update(OrdinaryMemoRoot, { create, version: 0 });
			expect(memoNode.textContent).toBe('memo-v0-1');
			ordinary.update(OrdinaryMemoRoot, { create, version: 1 });
			expect(ordinary.find('.ordinary-memo-value')).toBe(memoNode);
			expect(memoNode.textContent).toBe('memo-v1-2');

			await firstResources.settleRound(0);
			expect(first.find('.activity-value').textContent).toBe('activity-v0');
			expect(first.find('.activity-summary').textContent).toBe('activity-summary-v0');
			expect(first.find('.insights-value').textContent).toBe('insights-v0');
			expect(first.find('.insights-chart').textContent).toBe('insights-chart-v0');
			expect(firstResources.calls.slice().sort()).toEqual([
				'activity-summary:0',
				'activity:0',
				'insights-chart:0',
				'insights:0',
			]);
			expect(second.find('.fallback').textContent).toBe('panels-loading');

			await secondResources.settleRound(1);
			expect(second.find('.activity-value').textContent).toBe('activity-v1');
			expect(second.find('.activity-summary').textContent).toBe('activity-summary-v1');
			expect(second.find('.insights-value').textContent).toBe('insights-v1');
			expect(second.find('.insights-chart').textContent).toBe('insights-chart-v1');
			expect(secondResources.calls.slice().sort()).toEqual([
				'activity-summary:1',
				'activity:1',
				'insights-chart:1',
				'insights:1',
			]);
			expect(ordinary.find('.ordinary-memo-value')).toBe(memoNode);
			expect(memoNode.textContent).toBe('memo-v1-2');
		} finally {
			second.unmount();
			ordinary.unmount();
			first.unmount();
		}
	});

	it('uses sibling requests started before their independent boundaries render', async () => {
		const requests: Array<{ name: string } & Deferred<string>> = [];
		const load = (name: string) => {
			const request = { name, ...deferred<string>() };
			requests.push(request);
			return request.promise;
		};
		const root = mount(IndependentWarmRoot, { content: IndependentWarmPanels, load });
		try {
			expect(root.find('.first-pending').textContent).toBe('first pending');
			expect(root.find('.second-pending').textContent).toBe('second pending');
			expect(requests.map((request) => request.name)).toEqual(['first', 'second']);
			await act(() => requests[1].resolve('second result'));
			expect(root.find('.first-pending').textContent).toBe('first pending');
			expect(root.find('.independent-warm-value').textContent).toBe('second result');
			await act(() => requests[0].resolve('first result'));
			expect(root.findAll('.independent-warm-value').map((node) => node.textContent)).toEqual([
				'first result',
				'second result',
			]);
			expect(requests.map((request) => request.name)).toEqual(['first', 'second']);
		} finally {
			root.unmount();
		}
	});

	it('does not warm the final template after setup returns an alternate subtree', async () => {
		const resources = resourceFetcher();
		const r = mount(EarlyReturnPanelsHost, {
			load: resources.load,
			version: 0,
			alternate: true,
		});

		expect(resources.calls).toEqual(['alternate:0']);
		await act(() => resources.settle('alternate', 0));
		expect(r.find('.alternate-panel').textContent).toBe('alternate-v0');
		expect(resources.calls).toEqual(['alternate:0']);
		r.unmount();
	});

	it('does not refetch an earlier fulfilled sibling when only the later sibling suspends', async () => {
		const resources = resourceFetcher();
		const r = mount(VersionedSiblingsHost, {
			load: resources.load,
			stableVersion: 0,
			changingVersion: 0,
		});
		await act(() => resources.settle('stable', 0));
		await act(() => resources.settle('changing', 0));
		expect([...resources.calls].sort()).toEqual(['changing:0', 'stable:0']);

		r.update(VersionedSiblingsHost, {
			load: resources.load,
			stableVersion: 0,
			changingVersion: 1,
		});
		expect(resources.calls).toEqual(['stable:0', 'changing:0', 'changing:1']);
		await act(() => resources.settle('changing', 1));
		expect(r.find('.stable').textContent).toBe('stable-v0');
		expect(r.find('.changing').textContent).toBe('changing-v1');
		expect(resources.calls).toHaveLength(3);
		r.unmount();
	});

	it('warms repeated instances of the same component and dependency values', async () => {
		const resources = resourceFetcher();
		const r = mount(RepeatedPanelsHost, { load: resources.load, version: 0 });

		// One call per concrete component instance, both before either settles.
		expect(resources.calls).toEqual(['repeated:0', 'repeated:0']);
		await act(() => resources.settle('repeated', 0));
		expect(r.findAll('.repeated-panel').map((node: Element) => node.textContent)).toEqual([
			'repeated-v0',
			'repeated-v0',
		]);
		expect(resources.calls).toHaveLength(2);
		r.unmount();
	});

	it('preserves distinct results across more than 64 same-dependency component occurrences', async () => {
		const occurrenceCount = 65;
		const calls: string[] = [];
		const jobs: Deferred<string>[] = [];
		const load = (resource: string, version: number) => {
			calls.push(`${resource}:${version}`);
			const job = deferred<string>();
			jobs.push(job);
			return job.promise;
		};
		const expected = Array.from(
			{ length: occurrenceCount },
			(_, index) => `value-${index.toString().padStart(3, '0')}`,
		);
		const r = mount(ManyRepeatedPanelsHost, { load, version: 0 });

		// Every adjacent occurrence starts before any promise settles, even though
		// the component, call site, and dependency values are identical.
		expect(jobs).toHaveLength(occurrenceCount);
		expect(calls).toHaveLength(occurrenceCount);
		expect(calls.every((call) => call === 'repeated:0')).toBe(true);

		await act(() => {
			for (let index = occurrenceCount - 1; index >= 0; index--) {
				jobs[index].resolve(expected[index]);
			}
		});

		expect(r.findAll('.repeated-panel').map((node: Element) => node.textContent)).toEqual(expected);
		expect(calls).toHaveLength(occurrenceCount);
		r.unmount();
	});

	it('starts distinct sibling panels and nested children in the first attempt', async () => {
		const resources = resourceFetcher();
		const r = mount(AdjacentPanelsHost, { load: resources.load, version: 0 });
		const expected = ['activity-summary:0', 'activity:0', 'insights-chart:0', 'insights:0'];

		expect([...resources.calls].sort()).toEqual(expected);
		expect(r.find('.fallback').textContent).toBe('panels-loading');

		await act(() => resources.settle('activity', 0));
		await act(() => resources.settle('activity-summary', 0));
		await act(() => resources.settle('insights', 0));
		await act(() => resources.settle('insights-chart', 0));

		expect(r.find('.activity-value').textContent).toBe('activity-v0');
		expect(r.find('.activity-summary').textContent).toBe('activity-summary-v0');
		expect(r.find('.insights-value').textContent).toBe('insights-v0');
		expect(r.find('.insights-chart').textContent).toBe('insights-chart-v0');
		expect([...resources.calls].sort()).toEqual(expected);
		r.unmount();
	});

	it('warms an async descendant through multiple forward-declared synchronous wrappers', async () => {
		const resources = resourceFetcher();
		const root = mount(SyncWarmBranchesHost, { load: resources.load, version: 0 });
		const expected = ['sync-warm-direct:0', 'sync-warm-leaf:0'];

		expect([...resources.calls].sort()).toEqual(expected);
		expect(root.find('.fallback').textContent).toBe('sync-warm-loading');

		await act(() => {
			resources.settle('sync-warm-direct', 0);
			resources.settle('sync-warm-leaf', 0);
		});

		expect(root.find('.sync-warm-direct').textContent).toBe('sync-warm-direct-v0');
		expect(root.find('.sync-warm-leaf').textContent).toBe('sync-warm-leaf-v0');
		expect([...resources.calls].sort()).toEqual(expected);
		root.unmount();
	});

	it.each([
		['use', 'use(Theme)'],
		['aliased use', 'read(Theme)'],
		['useContext', 'readContext(Theme)'],
		['namespace use', 'Octane.use(Theme)'],
	])(
		'defers a later context consumer using %s until its preceding sibling resolves',
		async (name, read) => {
			const source = `
			import { createContext, use, use as read, useContext as readContext } from 'octane';
			import * as Octane from 'octane';
			const Theme = createContext('default');
			function Profile(props) @{
				const theme = ${read};
				<span class="context-profile">{props.label + ':' + theme as string}</span>
			}
			function Provider(props) @{
				<Theme value={props.theme}><Profile label={props.label} /></Theme>
			}
			export function DefaultProfile(props) @{ <Profile label={props.label} /> }
			export function setDefault(value) { Theme.defaultValue = value; }
			function AsyncSibling(props) @{
				const value = use(props.load('context-sibling', 0));
				<span class="context-sibling">{value as string}</span>
			}
			function Branches(props) @{
				<main>
					<AsyncSibling load={props.load} />
					<Provider label={props.profile.label} theme={props.theme} />
				</main>
			}
			export function App(props) @{
				@try { <Branches load={props.load} profile={props.profile} theme={props.theme} /> }
				@pending { <span class="context-pending">loading</span> }
			}
		`;
			for (const dev of [false, true]) {
				const client = loadCompiledFixtureSource(source, {
					id: `context-consumer-${name.replace(/\W+/g, '-')}.tsrx`,
					mode: 'client',
					compileOptions: { hmr: false, dev },
				});
				const resources = resourceFetcher();
				const reads: string[] = [];
				const profile = {
					get label() {
						reads.push('label');
						return 'Ada';
					},
				};
				const root = mount(client.App, { load: resources.load, profile, theme: 'provided' });
				try {
					expect(resources.calls).toEqual(['context-sibling:0']);
					expect(root.find('.context-pending').textContent).toBe('loading');
					expect(reads).toEqual([]);
					await act(() => resources.settle('context-sibling', 0));
					const node = root.find('.context-profile');
					expect(node.textContent).toBe('Ada:provided');
					expect(root.find('.context-sibling').textContent).toBe('context-sibling-v0');
					root.update(client.App, { load: resources.load, profile, theme: 'updated' });
					expect(root.find('.context-profile')).toBe(node);
					expect(node.textContent).toBe('Ada:updated');
				} finally {
					root.unmount();
				}
				const defaultRoot = mount(client.DefaultProfile, { label: 'Ada' });
				try {
					const node = defaultRoot.find('.context-profile');
					expect(node.textContent).toBe('Ada:default');
					client.setDefault('next default');
					defaultRoot.update(client.DefaultProfile, { label: 'Ada' });
					expect(defaultRoot.find('.context-profile')).toBe(node);
					expect(node.textContent).toBe('Ada:next default');
				} finally {
					defaultRoot.unmount();
				}
			}
		},
	);

	it.each(['same-module', 'imported'])(
		'starts async child work (%s) behind a known context provider with its sibling',
		async (kind) => {
			const child = `
			export function AsyncLeaf(props) @{
				const value = use(props.load('context-leaf', 0));
				<span class="context-leaf">{value as string}</span>
			}
		`;
			const imported = loadCompiledFixtureSource(`import { use } from 'octane'; ${child}`, {
				id: 'imported-context-async-child.tsrx',
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			});
			const client = loadCompiledFixtureSource(
				`
			import { createContext, use } from 'octane';
			${kind === 'imported' ? "import { AsyncLeaf } from './context-child';" : child}
			const Theme = createContext('default');
			function Provider(props) @{
				<Theme value="provided"><AsyncLeaf load={props.load} /></Theme>
			}
			function AsyncSibling(props) @{
				const value = use(props.load('context-sibling', 0));
				<span class="context-sibling">{value as string}</span>
			}
			function Branches(props) @{
				<main><AsyncSibling load={props.load} /><Provider load={props.load} /></main>
			}
			export function App(props) @{
				@try { <Branches load={props.load} /> }
				@pending { <span class="context-pending">loading</span> }
			}
		`,
				{
					id: `${kind}-context-async-tree.tsrx`,
					mode: 'client',
					compileOptions: { hmr: false, dev: false },
					runtimeModules: { './context-child': imported },
				},
			);
			const resources = resourceFetcher();
			const root = mount(client.App, { load: resources.load });
			try {
				expect([...resources.calls].sort()).toEqual(['context-leaf:0', 'context-sibling:0']);
				expect(root.find('.context-pending').textContent).toBe('loading');
				await act(() => {
					resources.settle('context-leaf', 0);
					resources.settle('context-sibling', 0);
				});
				expect(root.find('.context-leaf').textContent).toBe('context-leaf-v0');
				expect(root.find('.context-sibling').textContent).toBe('context-sibling-v0');
			} finally {
				root.unmount();
			}
		},
	);

	it.each([
		['destructured props', '{ label }', 'label'],
		['aliased destructured props', '{ label: name }', 'name'],
		['direct prop access', 'props', 'props.label'],
	])(
		'does not read a synchronous child with %s before an earlier sibling resolves',
		async (description, parameter, label) => {
			const source = `
				import { use, useState } from 'octane';

				function SynchronousChild(${parameter}) @{
					const [revision] = useState(0);
					<span class="synchronous-profile">{${label} + revision as string}</span>
				}

				function AsyncSibling(props) @{
					const value = use(props.load('profile-sibling', props.version));
					<span class="profile-sibling">{value as string}</span>
				}

				function Branches(props) @{
					<main>
						<AsyncSibling load={props.load} version={props.version} />
						<SynchronousChild label={props.profile.label} />
					</main>
				}

				export function App(props) @{
					<>
						@try {
							<Branches load={props.load} version={props.version} profile={props.profile} />
						} @pending {
							<span class="profile-pending">loading</span>
						}
					</>
				}
			`;
			const client = loadCompiledFixtureSource(source, {
				id: `${description.replace(/\W+/g, '-')}-synchronous-child.tsrx`,
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			});
			const resources = resourceFetcher();
			const reads: string[] = [];
			const profile = new Proxy(
				{ label: 'Ada' },
				{
					get(target, property, receiver) {
						if (property === 'label') reads.push(property);
						return Reflect.get(target, property, receiver);
					},
				},
			);
			const root = mount(client.App, { load: resources.load, version: 0, profile });

			expect(resources.calls).toEqual(['profile-sibling:0']);
			expect(root.find('.profile-pending').textContent).toBe('loading');
			expect(reads).toEqual([]);

			await act(() => resources.settle('profile-sibling', 0));

			expect(root.find('.profile-sibling').textContent).toBe('profile-sibling-v0');
			expect(root.find('.synchronous-profile').textContent).toBe('Ada0');
			expect(reads).toEqual(['label']);
			root.unmount();
		},
	);

	it.each([
		['key', 'key="stable"', ''],
		['ref', 'ref={props.capture}', ' ref={props.ref}'],
	])(
		'does not read a synchronous child with a %s before an earlier sibling resolves',
		async (kind, componentAttribute, hostAttribute) => {
			const source = `
				import { use } from 'octane';

				function SynchronousChild(props) @{
					<span class="decorated-profile"${hostAttribute}>{props.label as string}</span>
				}

				function Wrapper(props) @{
					<SynchronousChild ${componentAttribute} label={props.label} />
				}

				function AsyncSibling(props) @{
					const value = use(props.load('decorated-sibling', props.version));
					<span class="decorated-sibling">{value as string}</span>
				}

				function Branches(props) @{
					<main>
						<AsyncSibling load={props.load} version={props.version} />
						<Wrapper label={props.profile.label} capture={props.capture} />
					</main>
				}

				export function App(props) @{
					<>
						@try {
							<Branches
								load={props.load}
								version={props.version}
								profile={props.profile}
								capture={props.capture}
							/>
						} @pending {
							<span class="decorated-pending">loading</span>
						}
					</>
				}
			`;
			const client = loadCompiledFixtureSource(source, {
				id: `${kind}-synchronous-child.tsrx`,
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			});
			const resources = resourceFetcher();
			const reads: string[] = [];
			const attachments: (Element | null)[] = [];
			const capture = (node: Element | null) => {
				attachments.push(node);
			};
			const profile = new Proxy(
				{ label: 'Ada' },
				{
					get(target, property, receiver) {
						if (property === 'label') reads.push(property);
						return Reflect.get(target, property, receiver);
					},
				},
			);
			const root = mount(client.App, { load: resources.load, version: 0, profile, capture });

			expect(resources.calls).toEqual(['decorated-sibling:0']);
			expect(root.find('.decorated-pending').textContent).toBe('loading');
			expect(reads).toEqual([]);
			expect(attachments).toEqual([]);

			await act(() => resources.settle('decorated-sibling', 0));

			const child = root.find('.decorated-profile');
			expect(child.textContent).toBe('Ada');
			expect(root.find('.decorated-sibling').textContent).toBe('decorated-sibling-v0');
			expect(attachments).toEqual(kind === 'ref' ? [child] : []);
			root.unmount();
			expect(attachments).toEqual(kind === 'ref' ? [child, null] : []);
		},
	);

	it.each([
		['destructured props', '{ load, version }', 'load', 'version'],
		['aliased destructured props', '{ load: fetch, version: revision }', 'fetch', 'revision'],
		['direct prop access', 'props', 'props.load', 'props.version'],
	])(
		'starts an async descendant through a stateful wrapper with %s',
		async (description, parameter, load, version) => {
			const source = `
				import { use, useState } from 'octane';

				function Wrapper(${parameter}) @{
					const [count] = useState(0);
					<section data-count={count}>
						<AsyncLeaf load={${load}} version={${version}} />
					</section>
				}

				function AsyncLeaf(props) @{
					const value = use(props.load('prop-wrapper-leaf', props.version));
					<span class="prop-wrapper-leaf">{value as string}</span>
				}

				function AsyncSibling(props) @{
					const value = use(props.load('prop-wrapper-sibling', props.version));
					<span class="prop-wrapper-sibling">{value as string}</span>
				}

				function Branches(props) @{
					<main>
						<AsyncSibling load={props.load} version={props.version} />
						<Wrapper load={props.load} version={props.version} />
					</main>
				}

				export function App(props) @{
					<>
						@try {
							<Branches load={props.load} version={props.version} />
						} @pending {
							<span class="prop-wrapper-pending">loading</span>
						}
					</>
				}
			`;
			const client = loadCompiledFixtureSource(source, {
				id: `${description.replace(/\W+/g, '-')}-async-wrapper.tsrx`,
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			});
			const resources = resourceFetcher();
			const root = mount(client.App, { load: resources.load, version: 0 });
			const expected = ['prop-wrapper-leaf:0', 'prop-wrapper-sibling:0'];

			expect([...resources.calls].sort()).toEqual(expected);
			expect(root.find('.prop-wrapper-pending').textContent).toBe('loading');

			await act(() => {
				resources.settle('prop-wrapper-leaf', 0);
				resources.settle('prop-wrapper-sibling', 0);
			});

			expect(root.find('.prop-wrapper-leaf').textContent).toBe('prop-wrapper-leaf-v0');
			expect(root.find('.prop-wrapper-sibling').textContent).toBe('prop-wrapper-sibling-v0');
			expect([...resources.calls].sort()).toEqual(expected);
			root.unmount();
		},
	);

	it.each([
		[
			'component',
			'function MutableComponent(props) { return <span>initially synchronous</span>; }',
		],
		['context provider', 'let MutableComponent = createContext(0);'],
	])(
		'starts async work hidden behind a reassigned same-module %s before its sibling resolves',
		async (_kind, declaration) => {
			const source = `
			import { createContext, use } from 'octane';
			${declaration}

			function AsyncReplacement(props) @{
				const value = use(props.load('mutable-reassigned', props.version));
				<span class="mutable-warm-reassigned">{value as string}</span>
			}

			function AsyncSibling(props) @{
				const value = use(props.load('mutable-sibling', props.version));
				<span class="mutable-warm-sibling">{value as string}</span>
			}

			function Wrapper(props) @{
				<MutableComponent load={props.load} version={props.version} />
			}

			MutableComponent = AsyncReplacement;

			function Branches(props) @{
				<main>
					<AsyncSibling load={props.load} version={props.version} />
					<Wrapper load={props.load} version={props.version} />
				</main>
			}

			export function App(props) @{
				<>
					@try {
						<Branches load={props.load} version={props.version} />
					} @pending {
						<span class="mutable-warm-pending">loading</span>
					}
				</>
			}
		`;
			const client = loadCompiledFixtureSource(source, {
				id: 'mutable-component-warming.tsrx',
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			});
			const resources = resourceFetcher();
			const root = mount(client.App, { load: resources.load, version: 0 });
			const expected = ['mutable-reassigned:0', 'mutable-sibling:0'];

			expect([...resources.calls].sort()).toEqual(expected);
			expect(root.find('.mutable-warm-pending').textContent).toBe('loading');

			await act(() => {
				resources.settle('mutable-reassigned', 0);
				resources.settle('mutable-sibling', 0);
			});

			expect(root.find('.mutable-warm-reassigned').textContent).toBe('mutable-reassigned-v0');
			expect(root.find('.mutable-warm-sibling').textContent).toBe('mutable-sibling-v0');
			expect([...resources.calls].sort()).toEqual(expected);
			root.unmount();
		},
	);

	it('warms again when an update returns to previously consumed dependency values', async () => {
		const resources = freshResourceFetcher();
		const expectedRound = (version: number) =>
			['activity', 'activity-summary', 'insights', 'insights-chart']
				.map((resource) => `${resource}:${version}`)
				.sort();
		const r = mount(AdjacentPanelsHost, { load: resources.load, version: 0 });
		expect([...resources.calls].sort()).toEqual(expectedRound(0));
		await resources.settleRound(0);

		r.update(AdjacentPanelsHost, { load: resources.load, version: 1 });
		expect(resources.calls.slice(4).sort()).toEqual(expectedRound(1));
		await resources.settleRound(1);

		r.update(AdjacentPanelsHost, { load: resources.load, version: 0 });
		// Returning to 0 is a fresh suspension episode. Consumed warm entries from
		// the initial mount must not serialize the sibling/nested fetch starts.
		expect(resources.calls.slice(8).sort()).toEqual(expectedRound(0));
		await resources.settleRound(0);
		expect(resources.calls).toHaveLength(12);
		r.unmount();
	});

	it('warms all adjacent resources after a same-deps hide and remount', async () => {
		const resources = freshResourceFetcher();
		const expected = ['activity-summary:0', 'activity:0', 'insights-chart:0', 'insights:0'];
		const r = mount(AdjacentPanelsHost, { load: resources.load, version: 0, show: true });
		expect([...resources.calls].sort()).toEqual(expected);
		await resources.settleRound(0);

		r.update(AdjacentPanelsHost, { load: resources.load, version: 0, show: false });
		r.update(AdjacentPanelsHost, { load: resources.load, version: 0, show: true });
		expect(resources.calls.slice(4).sort()).toEqual(expected);
		await resources.settleRound(0);
		expect(resources.calls).toHaveLength(8);
		r.unmount();
	});

	it('starts Strong siblings whose props are inline calculations in the first attempt', async () => {
		// Strong caches an inline prop calculation like a named const. The warm
		// plan runs outside the parent's body, so it still has to reach the
		// second panel through the authored prop expression.
		const client = loadCompiledFixtureSource(
			`
				'use strong';
				import { use } from 'octane';

				function nextVersion(version: number): number {
					return version + 1;
				}

				function Panel(props) @{
					const value = use(props.load(props.name, props.version));
					<span class="strong-calculated-panel">{value as string}</span>
				}

				function Panels(props) @{
					<main>
						<Panel name="first" load={props.load} version={nextVersion(props.version)} />
						<Panel name="second" load={props.load} version={nextVersion(props.version)} />
					</main>
				}

				export function App(props) @{
					<>
						@try {
							<Panels load={props.load} version={props.version} />
						} @pending {
							<span class="strong-calculated-pending">loading</span>
						}
					</>
				}
			`,
			{
				id: 'strong-calculated-warm-panels.tsrx',
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			},
		);
		const resources = resourceFetcher();
		const root = mount(client.App, { load: resources.load, version: 0 });

		expect([...resources.calls].sort()).toEqual(['first:1', 'second:1']);
		expect(root.find('.strong-calculated-pending').textContent).toBe('loading');

		await act(() => resources.settle('first', 1));
		await act(() => resources.settle('second', 1));
		expect(
			root.findAll('.strong-calculated-panel').map((node: Element) => node.textContent),
		).toEqual(['first-v1', 'second-v1']);
		expect(resources.calls).toHaveLength(2);
		root.unmount();
	});

	it('omits warm plans for synchronous useSignal$ chains while still warming async descendants through them', async () => {
		const syncSource = `
			import { useSignal$ } from 'octane/signals/client';
			let setCounter: (() => void) | null = null;
			function Leaf() @{ <span>leaf</span> }
			function Counter() @{
				const count$ = useSignal$(0);
				setCounter = () => count$.set((v) => v + 1);
				<div>{count$}<Leaf /></div>
			}
			export function App() @{ <Counter /> }
		`;
		const compiled = compile(syncSource, 'sync-signal-warm.tsrx', { hmr: false, dev: false }).code;
		expect(compiled).not.toContain('registerWarmPlan');
		expect(compiled).not.toContain('markWarm');

		const asyncMod = loadCompiledFixtureSource(
			`
			import { use } from 'octane';
			import { useSignal$ } from 'octane/signals/client';
			function AsyncPanel(props) @{
				const value = use(props.load(props.name, props.version));
				<p class="sig-async-panel">{value as string}</p>
			}
			function SignalWrapper(props) @{
				const count$ = useSignal$(0);
				<div><span>{count$}</span><AsyncPanel name={props.name} load={props.load} version={props.version} /></div>
			}
			export function App(props) @{
				@try {
					<div>
						<SignalWrapper name="a" load={props.load} version={props.version} />
						<SignalWrapper name="b" load={props.load} version={props.version} />
					</div>
				} @pending {
					<span class="sig-async-pending">loading</span>
				}
			}
		`,
			{
				id: 'signal-wrapper-async-warm.tsrx',
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
				runtimeModules: { 'octane/signals/client': SignalsClientRuntime },
			},
		);
		const resources = resourceFetcher();
		const root = mount(asyncMod.App, { load: resources.load, version: 0 });
		expect([...resources.calls].sort()).toEqual(['a:0', 'b:0']);
		await act(() => resources.settle('a', 0));
		await act(() => resources.settle('b', 0));
		expect(root.findAll('.sig-async-panel').map((n: Element) => n.textContent)).toEqual([
			'a-v0',
			'b-v0',
		]);
		root.unmount();
	});
});
