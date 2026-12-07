import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import { compile } from '../../packages/octane/src/compiler/compile.js';
import { slotHooks } from '../../packages/octane/src/compiler/slot-hooks.js';
import { findPrivateCompiledContexts } from '../../packages/octane/src/compiler/private-context.js';
import {
	createOctaneCompiler,
	findVoidRootImports,
} from '../../packages/octane/src/compiler/bundler.js';
import { knownAttributeSpreads } from '../../packages/stylex/src/compiler-contract.js';
import { verifyScenario } from '../bundle-size/verify-reachability.mjs';
import { generateStylexCSS, transformStylex } from '../../packages/stylex/src/transform.js';
import { measureOpaqueAttributes } from './opaque-attributes.mjs';
import {
	BUNDLE_CASES,
	baselineUnavailableReason,
	entrySource,
	gitBlobHash,
	verifyBundleInputs,
	verifyTransitionBoundary,
} from './bundle-boundaries.mjs';

test('opaque scalar rows do not activate signal owner allocations', async (t) => {
	const directory = path.resolve('packages/octane');
	const app = `import {createRoot, flushSync} from 'octane';
function Row(props) @{
 <article data-row={props.item.id}><span title={props.item.label}>{props.item.label as string}</span><input /></article>
}
function List(props) @{
 <main>@for (const item of props.items; key item.id) { <Row item={item} /> }</main>
}
export function mount(parent, items) {
 const root = createRoot(parent); root.render(List, {items});
 return {update(items) { flushSync(() => root.render(List, {items})); }, dispose() {root.unmount();}};
}`;
	const contents = compile(app, path.join(directory, 'SignalFreeOwners.tsrx'), {
		mode: 'client',
		dev: false,
		hmr: false,
	}).code;
	const bundle = await build({
		stdin: { contents, resolveDir: directory },
		bundle: true,
		write: false,
		minify: true,
		format: 'esm',
		platform: 'browser',
		target: 'es2022',
		legalComments: 'none',
		tsconfigRaw: { compilerOptions: {} },
		define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
	});
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	const api = await import(
		'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
	);
	const host = window.document.createElement('div');
	window.document.body.append(host);
	const items = Array.from({ length: 100 }, (_, i) => ({ id: String(i), label: 'Row ' + i }));
	const stringify = JSON.stringify;
	const freeze = Object.freeze;
	let serializedIdentities = 0;
	let frozenOwners = 0;
	// Count the public renderer-owner shape without changing framework source.
	// Serialization is observed only during this compiled scalar view's work.
	JSON.stringify = function (...args) {
		serializedIdentities++;
		return Reflect.apply(stringify, this, args);
	};
	Object.freeze = function (value) {
		if (value && typeof value === 'object' && 'documentOwner' in value && 'instanceKey' in value)
			frozenOwners++;
		return freeze(value);
	};
	let root;
	try {
		root = api.mount(host, items);
		assert.equal(host.querySelectorAll('article').length, items.length);
		const first = host.querySelector('article[data-row="0"]');
		const input = first.querySelector('input');
		input.value = 'typed before reorder';
		for (let i = 0; i < 4; i++) {
			const updated = items.map((item) => ({ ...item, label: 'Update ' + i + ' ' + item.id }));
			root.update(i % 2 === 0 ? updated.toReversed() : updated);
			assert.equal(host.querySelector('article[data-row="0"]'), first);
			assert.equal(first.querySelector('input'), input);
			assert.equal(input.value, 'typed before reorder');
			assert.equal(first.querySelector('span').title, 'Update ' + i + ' 0');
			assert.equal(first.querySelector('span').textContent, 'Update ' + i + ' 0');
		}
		root.dispose();
		root = undefined;
		assert.equal(host.childNodes.length, 0);
	} finally {
		JSON.stringify = stringify;
		Object.freeze = freeze;
		root?.dispose();
		host.remove();
	}
	assert.equal(frozenOwners, 0, 'Scalar values must not allocate renderer signal owners.');
	assert.equal(serializedIdentities, 0, 'Scalar values must not serialize signal instance paths.');
});

const SCENE_BOUNDARY_OPTIONS = {
	rendererRegistry: { scene: { target: 'universal', module: 'octane/universal' } },
	rendererBoundaries: {
		'@scene/bridge': {
			Canvas: { ownerRenderer: 'dom', childRenderer: 'scene', prop: 'children' },
		},
	},
};
// Render a `<Canvas>` renderer boundary beside `output` in the same module.
const withSceneBoundary = (source, output) =>
	"import {Canvas} from '@scene/bridge';\n" +
	source.replace(output, `<><Canvas><mesh /></Canvas>${output}</>`);
const scenario = (id) => BUNDLE_CASES.find((entry) => entry.id === id);
const source = (name) => ({ path: `packages/octane/src/${name}` });
const alien = (version = '3.2.1') => ({
	path: 'node_modules/alien-signals/esm/system.mjs',
	package: { name: 'alien-signals', version },
});

test('ordinary server lists defer signal identity work and real handles preserve opaque keys', async (t) => {
	const directory = path.resolve('packages/octane');
	const app = `function Row(props) @{
 const value = props.produce(props.item.label);
 <section><output>{value as string}</output><input value={value}/></section>
}
function List(props) @{
 <main>@for (const item of props.items; key item.key) { <Row item={item} produce={props.produce}/> }</main>
}
export function render(items, produce) { return renderToString(List, {items, produce}); }
import {renderToString} from 'octane/server';`;
	// Rows receive real handles through an opaque prop, so the module opts in.
	const contents = compile(app, path.join(directory, 'KeyedServerOutput.tsrx'), {
		mode: 'server',
		dev: false,
		hmr: false,
		opaqueSignalHandles: true,
	}).code;
	const bundle = await build({
		stdin: {
			contents: contents + '\nexport {__signalAt} from "octane/signals";',
			resolveDir: directory,
		},
		bundle: true,
		write: false,
		minify: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		legalComments: 'none',
		tsconfigRaw: { compilerOptions: {} },
		define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
	});
	const api = await import(
		'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
	);
	let coercions = 0;
	const items = Array.from({ length: 100 }, (_, index) => ({
		label: 'Row ' + index,
		key: {
			[Symbol.toPrimitive]() {
				coercions++;
				throw new Error('Object-key signal identities must not coerce user keys.');
			},
		},
	}));
	const window = new Window();
	t.after(() => window.close());
	const fragment = window.document.createElement('template');
	for (const rows of [items, items.toReversed()]) {
		const scalar = api.render(rows, (label) => label);
		fragment.innerHTML = scalar.html;
		assert.deepEqual(
			[...fragment.content.querySelectorAll('output')].map((node) => node.textContent),
			rows.map((item) => item.label),
		);
		assert.deepEqual(
			[...fragment.content.querySelectorAll('input')].map((node) => node.value),
			rows.map((item) => item.label),
		);
		assert.equal(scalar.signals, undefined);
	}
	assert.equal(coercions, 0, 'Ordinary rows must not serialize optional signal list identities.');
	for (const rows of [items, items.toReversed()]) {
		const used = api.render(rows, (label) => api.__signalAt('i:keyed-server-output', label));
		fragment.innerHTML = used.html;
		const controls = [...fragment.content.querySelectorAll('input')];
		assert.deepEqual(
			[...fragment.content.querySelectorAll('output')].map((node) => node.textContent),
			rows.map((item) => item.label),
		);
		assert.deepEqual(
			controls.map((node) => node.value),
			rows.map((item) => item.label),
		);
		const identities = controls.map((node) => node.getAttribute('data-octane-signal-control'));
		assert.ok(identities.every((identity) => identity !== null));
		assert.equal(new Set(identities).size, items.length);
	}
	assert.equal(
		coercions,
		0,
		'Actual signal handles must preserve object identity without coercion.',
	);
	t.diagnostic(
		JSON.stringify({ scalarRows: 200, scalarKeyCoercions: 0, usedKeyCoercions: coercions }),
	);
});

test('entry fixtures retain precisely the named public functions', () => {
	assert.equal(entrySource(scenario('ordinary-client')), 'export { createRoot } from "octane";\n');
	assert.equal(
		entrySource(scenario('ordinary-server')),
		'export { renderToString } from "octane/server";\n',
	);
	assert.equal(
		entrySource(scenario('engine')),
		'export { createScope, query } from "octane/signals";\n',
	);
	assert.equal(BUNDLE_CASES.filter((entry) => entry.baseline).length, 10);
	for (const id of [
		'binding-scalar',
		'binding-structural',
		'engine',
		'native-client',
		'native-server',
		'compiled-plain-signals',
		'streamed-signals-bootstrap',
		'streamed-signal-results-bootstrap',
	]) {
		assert.equal(scenario(id).baseline, 'if-exported');
		assert.equal(
			baselineUnavailableReason(scenario(id), { '.': './src/index.ts' }),
			`Archived baseline does not export ${scenario(id).request}.`,
		);
		assert.equal(
			baselineUnavailableReason(scenario(id), {
				[`.${scenario(id).request.slice('octane'.length)}`]: './src/bindings.ts',
			}),
			null,
		);
	}
	for (const id of ['ordinary-client', 'ordinary-server']) {
		// A malformed ordinary baseline must still fail, not silently skip its comparison.
		assert.equal(scenario(id).baseline, true);
		assert.equal(baselineUnavailableReason(scenario(id), {}), null);
	}
	assert.equal(
		entrySource(scenario('binding-scalar-controls-style')),
		'export { __adoptBindings } from "octane/dom-bindings";\n' +
			'export { __createBindingControls } from "octane/dom-binding-controls";\n' +
			'export { __createBindingStyles } from "octane/dom-binding-styles";\n',
	);
});

test('baseline blob evidence agrees with Git for exact UTF-8 source bytes', () => {
	const contents = Buffer.from('const sign = "α";\n');
	const git = execFileSync('git', ['hash-object', '--stdin'], {
		input: contents,
		encoding: 'utf8',
	}).trim();
	assert.equal(gitBlobHash(contents), git);
	assert.notEqual(gitBlobHash(contents), gitBlobHash(Buffer.from('const sign = "α";\r\n')));
});

test('ordinary entries allow protocol seams but reject both scoped and raw engines', () => {
	const ordinary = [source('runtime.ts'), source('signals/read-protocol.ts')];
	verifyBundleInputs(scenario('ordinary-client'), ordinary);
	assert.throws(
		() => verifyBundleInputs(scenario('ordinary-client'), [...ordinary, alien()]),
		/ordinary imports reached Alien Signals/,
	);
	assert.throws(
		() =>
			verifyBundleInputs(scenario('ordinary-client'), [...ordinary, source('signals/engine.ts')]),
		/ordinary imports reached the scoped engine/,
	);
});

test('ordinary client roots tree-shake native transitions and require emitted-byte evidence', () => {
	const ordinary = [source('runtime.ts'), source('signals/read-protocol.ts')];
	verifyTransitionBoundary(scenario('ordinary-client'), ordinary);
	for (const name of ['signals/pending.ts', 'signals/candidate-producers.ts']) {
		verifyTransitionBoundary(scenario('ordinary-client'), [
			...ordinary,
			{ ...source(name), bytesInOutput: 0 },
		]);
		assert.throws(
			() =>
				verifyTransitionBoundary(scenario('ordinary-client'), [
					...ordinary,
					{ ...source(name), bytesInOutput: 1 },
				]),
			/ordinary client retained transition orchestration/,
		);
		assert.throws(
			() => verifyTransitionBoundary(scenario('ordinary-client'), [...ordinary, source(name)]),
			/missing emitted-byte evidence/,
		);
	}
});

test('production public roots omit concrete native transitions while native reads retain them', async (t) => {
	const bundle = async (id) => {
		const entry = scenario(id);
		const directory = path.resolve('packages/octane');
		const native = `import {createRoot, startTransition} from 'octane';
import {useSignal$} from 'octane/signals/client';
function View() @{
 const count$ = useSignal$(0);
 <button onClick={() => startTransition(() => count$.set(count$.get() + 1))}>
  {String(count$.get()) as string}
 </button>
}
export function mount(parent) { const root = createRoot(parent); root.render(View); return root; }`;
		const contents =
			id === 'native-client'
				? compile(native, path.join(directory, 'NativeTransitionControl.tsrx'), {
						mode: 'client',
						dev: false,
						hmr: false,
						nativeReads: true,
					}).code
				: entrySource(entry);
		const result = await build({
			stdin: { contents, resolveDir: directory },
			bundle: true,
			write: false,
			minify: true,
			metafile: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
		});
		const outputs = Object.values(result.metafile.outputs);
		assert.equal(outputs.length, 1, `${id}: expected one production bundle`);
		const inputs = Object.keys(result.metafile.inputs).map((name) => ({
			path: path.resolve(name),
			bytesInOutput: outputs[0].inputs[name]?.bytesInOutput ?? 0,
			package: /\/node_modules\/alien-signals\//.test(name)
				? { name: 'alien-signals' }
				: /\/node_modules\/react(?:-dom)?\//.test(name)
					? { name: 'react' }
					: undefined,
		}));
		return { inputs, code: result.outputFiles[0].text };
	};
	const [ordinary, engine, native] = await Promise.all([
		bundle('ordinary-client'),
		bundle('engine'),
		bundle('native-client'),
	]);
	assert.ok(
		ordinary.inputs.some(
			(input) => /\/src\/runtime(?:\.ts|\/[^/]+\.ts)$/.test(input.path) && input.bytesInOutput > 0,
		),
		'The public createRoot control must retain its actual renderer.',
	);
	assert.match(ordinary.code, /createRoot/);
	verifyBundleInputs(scenario('ordinary-client'), ordinary.inputs);
	assert.ok(
		engine.inputs.some(
			(input) => input.path.endsWith('/src/signals/graph.ts') && input.bytesInOutput > 0,
		),
		'The independent engine control must retain its actual graph.',
	);
	assert.ok(
		native.inputs.some(
			(input) => input.path.endsWith('/src/signals/pending.ts') && input.bytesInOutput > 0,
		),
		'The compiled native-read control must retain pending signal state.',
	);
	for (const [label, closure] of [
		['independent engine', engine],
		['native client', native],
	])
		assert.ok(
			closure.inputs.every(
				(input) =>
					!input.path.endsWith('/src/signals/scope-streams.ts') || input.bytesInOutput === 0,
			),
			`The ${label} retained the scope stream capability without stream ingress.`,
		);
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	const api = await import(
		'data:text/javascript;base64,' + Buffer.from(native.code).toString('base64')
	);
	const host = window.document.createElement('div');
	window.document.body.append(host);
	const root = api.mount(host);
	try {
		const button = host.querySelector('button');
		assert.equal(button.textContent, '0');
		button.click();
		const deadline = performance.now() + 2_000;
		while (button.textContent !== '1' && performance.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 1));
		assert.equal(host.querySelector('button'), button);
		assert.equal(button.textContent, '1');
	} finally {
		root.unmount();
		host.remove();
	}
	verifyTransitionBoundary(scenario('ordinary-client'), ordinary.inputs);
});

// Only the renderer's transitions create pending signal state (pending.ts),
// but no import edge loads code only when both renderer and graph are present.
// package.json places it with the graph by default and with the renderer under
// `octane-islands`, which documents that load signals without the renderer use.
// The candidate producers for resources and derived cells follow it: by
// default the binding modules that create those cells carry them.
test('the octane-islands condition moves signal Actions from signal bundles into the renderer', async (t) => {
	const directory = path.resolve('packages/octane');
	const bundle = async (contents, conditions) => {
		const result = await build({
			stdin: { contents, resolveDir: directory },
			bundle: true,
			write: false,
			minify: true,
			metafile: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			...(conditions ? { conditions } : null),
		});
		const output = Object.values(result.metafile.outputs)[0];
		const bytes = (name) =>
			Object.entries(output.inputs)
				.filter(([input]) => input.endsWith(`/src/signals/${name}.ts`))
				.reduce((total, [, input]) => total + input.bytesInOutput, 0);
		return {
			code: result.outputFiles[0].text,
			pending: bytes('pending'),
			producers: bytes('candidate-producers'),
		};
	};
	const signalBundles = BUNDLE_CASES.filter(
		(entry) =>
			(entry.id === 'engine' || entry.rendererFree) &&
			!entry.graphFree &&
			!entry.compilePlain &&
			entry.platform === 'browser',
	);
	assert.ok(
		['engine', 'streamed-signals-bootstrap'].every((id) =>
			signalBundles.some((entry) => entry.id === id),
		),
	);
	for (const entry of signalBundles) {
		const graphPlaced = await bundle(entrySource(entry));
		assert.ok(
			graphPlaced.pending > 0,
			`${entry.id}: the default build keeps signal Actions with the graph.`,
		);
		// The engine entry imports the module that creates resources but creates none.
		if (entry.id === 'engine')
			assert.equal(graphPlaced.producers, 0, 'engine: kept a producer for cells it never creates.');
		const islands = await bundle(entrySource(entry), ['octane-islands']);
		assert.equal(islands.pending, 0, `${entry.id}: an islands signal bundle kept pending state.`);
		assert.equal(
			islands.producers,
			0,
			`${entry.id}: an islands signal bundle kept the candidate producers.`,
		);
	}
	const cells = `export { createScope, createResource, derived$, query } from 'octane/signals';`;
	assert.ok(
		(await bundle(cells)).producers > 0,
		'A default bundle that creates resources and derived cells must carry their producers.',
	);
	assert.equal((await bundle(cells, ['octane-islands'])).producers, 0);
	const ordinary = entrySource(scenario('ordinary-client'));
	const rendererOnly = await bundle(ordinary);
	assert.deepEqual([rendererOnly.pending, rendererOnly.producers], [0, 0]);
	// A renderer that reaches no transition runs no Action, so neither placement
	// carries the frame. The transition engine carries it in an islands build.
	const islandsRendererOnly = await bundle(ordinary, ['octane-islands']);
	assert.deepEqual([islandsRendererOnly.pending, islandsRendererOnly.producers], [0, 0]);
	const transitions = `export { createRoot, startTransition } from 'octane';`;
	const islandsRenderer = await bundle(transitions, ['octane-islands']);
	assert.ok(
		islandsRenderer.pending > 0 && islandsRenderer.producers > 0,
		'An islands build must carry signal Actions and their candidate producers with the renderer.',
	);

	// Both placements and module load orders stay complete. When the renderer
	// loads first, its Action imports signals only after it awaited. No component
	// reads them natively; the derived cell and resource use their own producers.
	const lateSignals = `export async function lateSignalAction(graphFirst) {
 if (graphFirst) await import('octane/signals');
 const { startTransition } = await import('octane');
 let release;
 const released = new Promise((resolve) => { release = resolve; });
 let ready;
 let action;
 const state = new Promise((resolve, reject) => { ready = { resolve, reject }; });
 startTransition(() => {
  action = (async () => {
   const { createResource, createScope, derived$, query, runWithSignalOwner } = await import('octane/signals');
   const scope = createScope({ scopeKey: 'late-islands-action' });
   const count = scope.signal$('count', 0);
   const doubled = scope.derived$('doubled', () => count.get() * 2);
   const tripled$ = derived$(() => count.get() * 3, { key: 'tripled' });
   const tripled = () => runWithSignalOwner(scope, () => tripled$.get());
   const lookup = query('late-islands-lookup', (value) => value * 10);
   const looked = createResource(scope, 'looked', () => lookup(count.get()));
   try { looked.get(); } catch (pending) { await pending; }
   const notifications = [];
   const stop = count.subscribe(() => notifications.push(count.get()));
   let staged;
   startTransition(() => {
    count.set(2);
    staged = [count.get(), doubled.get(), tripled()];
    try { looked.get(); } catch (pending) { if (typeof pending?.then !== 'function') throw pending; }
   });
   ready.resolve({ scope, count, tripled, looked, notifications, staged, stop });
   await released;
  })();
  action.catch((error) => ready.reject(error));
  return action;
 });
 return { state, release: () => { release(); return action; } };
}`;
	for (const conditions of [undefined, ['octane-islands']]) {
		const { code } = await bundle(lateSignals, conditions);
		for (const graphFirst of [false, true]) {
			const label = `${conditions ? 'renderer' : 'graph'} placement, ${graphFirst ? 'graph' : 'renderer'} first`;
			const api = await import(
				'data:text/javascript;base64,' + Buffer.from(code).toString('base64') + '#' + graphFirst
			);
			const pending = await api.lateSignalAction(graphFirst);
			const state = await pending.state;
			try {
				assert.deepEqual(
					state.staged,
					[2, 4, 6],
					`${label}: the transition scope reads its writes.`,
				);
				assert.deepEqual(
					[state.count.get(), state.tripled(), state.looked.get()],
					[0, 0, 0],
					`${label}: the write published before the Action settled.`,
				);
				assert.deepEqual(state.notifications, [], label);
				await pending.release();
				const deadline = performance.now() + 2_000;
				while (
					(state.notifications.length === 0 || state.looked.latest() !== 20) &&
					performance.now() < deadline
				)
					await new Promise((resolve) => setTimeout(resolve, 1));
				assert.deepEqual(
					[state.count.get(), state.tripled(), state.looked.latest()],
					[2, 6, 20],
					label,
				);
				assert.deepEqual(state.notifications, [2], label);
				state.count.set(3);
				assert.deepEqual([state.count.get(), state.tripled()], [3, 9], label);
				assert.deepEqual(state.notifications, [2, 3], label);
			} finally {
				state.stop();
				state.scope.dispose();
			}
			t.diagnostic(`${label}: signals staged and published once`);
		}
	}

	// A writable-only island bundle never installs the derived graph, even though
	// the islands renderer installs full pending signal actions.
	const writableOnlyIslands = `export async function writableOnlyIslandsAction() {
 const { startTransition } = await import('octane');
 const { createScope } = await import('octane/signals');
 const scope = createScope({ scopeKey: 'writable-only-islands' });
 const count = scope.signal$('count', 0);
 const notifications = [];
 const stop = count.subscribe(() => notifications.push(count.get()));
 let release;
 const gate = new Promise((resolve) => { release = resolve; });
 let staged;
 startTransition(async () => {
  count.set(5);
  staged = count.get();
  await gate;
 });
 const during = count.get();
 release();
 const deadline = performance.now() + 2_000;
 while (notifications.length === 0 && performance.now() < deadline)
  await new Promise((resolve) => setTimeout(resolve, 1));
 const after = count.get();
 stop();
 scope.dispose();
 return { staged, during, after, notifications };
}`;
	const { code: writableCode } = await bundle(writableOnlyIslands, ['octane-islands']);
	const writableApi = await import(
		'data:text/javascript;base64,' + Buffer.from(writableCode).toString('base64')
	);
	assert.deepEqual(
		await writableApi.writableOnlyIslandsAction(),
		{ staged: 5, during: 0, after: 5, notifications: [5] },
		'octane-islands writable-only transition must commit and notify subscribers without installDerivedGraph',
	);
});

for (const id of ['ordinary-client', 'ordinary-server']) {
	test(`${id} tree-shakes concrete native adapters and requires emitted-byte evidence`, () => {
		const ordinary = [source(id === 'ordinary-client' ? 'runtime.ts' : 'runtime.server.ts')];
		const adapters = ['client', 'server', 'collector', 'inspection', 'retry'].map((name) => ({
			...source(`signals/native-read-${name}.ts`),
			bytesInOutput: 0,
		}));
		verifyBundleInputs(scenario(id), [...ordinary, ...adapters]);
		for (const adapter of adapters) {
			assert.throws(
				() => verifyBundleInputs(scenario(id), [...ordinary, { ...adapter, bytesInOutput: 1 }]),
				/ordinary entry retained native adapter/,
			);
		}
		assert.throws(
			() =>
				verifyBundleInputs(scenario(id), [...ordinary, source('signals/native-read-client.ts')]),
			/missing emitted-byte evidence/,
		);
		// The event/read protocol and the server's empty seed-map seam are not
		// the optional driver factory. A mount-only client must not pull in hydration.
		verifyBundleInputs(scenario(id), [
			...ordinary,
			{ ...source('signals/read-protocol.ts'), bytesInOutput: 1 },
			{ ...source('signals/native-read-events.ts'), bytesInOutput: 1 },
			{
				...source('signals/native-read-seeds.ts'),
				bytesInOutput: id === 'ordinary-client' ? 0 : 36,
			},
		]);
		if (id === 'ordinary-client')
			assert.throws(
				() =>
					verifyBundleInputs(scenario(id), [
						...ordinary,
						{ ...source('signals/native-read-seeds.ts'), bytesInOutput: 1 },
					]),
				/mount-only root retained seed hydration/,
			);
	});
}

test('independent engine rejects rendering, compiler, DevTools, and the old Alien version', () => {
	const independent = [source('signals/index.ts'), source('signals/graph.ts')];
	verifyBundleInputs(scenario('engine'), [...independent, alien()], 'external');
	assert.throws(
		() => verifyBundleInputs(scenario('engine'), [...independent, alien()]),
		/vendored engine reached/,
	);
	assert.throws(
		() => verifyBundleInputs(scenario('engine'), independent, 'external'),
		/dependency is missing/,
	);
	assert.throws(
		() => verifyBundleInputs(scenario('engine'), [alien()], 'external'),
		/graph source is missing/,
	);
	verifyBundleInputs(scenario('engine'), independent);
	for (const filename of [
		'runtime.ts',
		'runtime.server.ts',
		'server/index.ts',
		'devtools-hook.ts',
	]) {
		assert.throws(
			() => verifyBundleInputs(scenario('engine'), [...independent, source(filename)]),
			/renderer or DevTools/,
		);
	}
	assert.throws(
		() => verifyBundleInputs(scenario('engine'), [...independent, source('compiler/compile.js')]),
		/compiler reached/,
	);
	assert.throws(
		() => verifyBundleInputs(scenario('engine'), [...independent, alien('1.0.4')], 'external'),
		/wrong Alien/,
	);
	assert.throws(() => verifyBundleInputs(scenario('engine'), []), /graph source is missing/);
	verifyBundleInputs(scenario('engine'), [
		...independent,
		{ ...source('signals/scope-streams.ts'), bytesInOutput: 0 },
	]);
	assert.throws(
		() =>
			verifyBundleInputs(scenario('engine'), [
				...independent,
				{ ...source('signals/scope-streams.ts'), bytesInOutput: 1 },
			]),
		/retained the scope stream capability/,
	);
});

test('native entries require their actual runtime and pinned engine', () => {
	verifyBundleInputs(scenario('native-client'), [source('runtime.ts'), source('signals/graph.ts')]);
	verifyBundleInputs(scenario('native-server'), [
		source('runtime.server.ts'),
		source('signals/graph.ts'),
	]);
	assert.throws(
		() => verifyBundleInputs(scenario('native-client'), [source('signals/graph.ts')]),
		/native runtime missing/,
	);
	assert.throws(
		() => verifyBundleInputs(scenario('native-server'), [source('runtime.server.ts')]),
		/graph source is missing/,
	);
});

test('scalar and result-only entries do not retain their optional implementations', () => {
	for (const binding of BUNDLE_CASES.filter((entry) => entry.graphFree)) {
		const selected = binding.bindingCapabilities.map((name) => source(`dom-binding-${name}.ts`));
		verifyBundleInputs(binding, selected);
		for (const filename of ['signals/engine.ts', 'signals/graph.ts', 'signals/facade.ts']) {
			assert.throws(
				() => verifyBundleInputs(binding, [...selected, source(filename)]),
				/binding entry reached the signal graph/,
			);
		}
		assert.throws(
			() => verifyBundleInputs(binding, [...selected, alien()]),
			/reached Alien Signals/,
		);
		for (const filename of ['runtime.ts', 'signals/native-read-client.ts', 'internal/client.ts']) {
			assert.throws(
				() => verifyBundleInputs(binding, [...selected, source(filename)]),
				/renderer or DevTools/,
			);
		}
		for (const capability of ['program', 'controls', 'styles', 'classes', 'signals']) {
			if (binding.bindingCapabilities.includes(capability)) continue;
			assert.throws(
				() => verifyBundleInputs(binding, [...selected, source(`dom-binding-${capability}.ts`)]),
				/unselected binding capability/,
			);
		}
		if (!binding.bindingCapabilities.includes('controls')) {
			assert.throws(
				() => verifyBundleInputs(binding, [...selected, source('signals/control-binding.ts')]),
				/unselected canonical control implementation/,
			);
		}
	}
	const inputs = [source('signals/engine.ts'), source('signals/graph.ts')];
	verifyBundleInputs(scenario('compiled-plain-signals'), inputs);
	verifyBundleInputs(scenario('compiled-plain-signals'), [
		...inputs,
		{ ...source('signals/computations.ts'), bytesInOutput: 0 },
	]);
	for (const bytesInOutput of [undefined, 1]) {
		assert.throws(
			() =>
				verifyBundleInputs(scenario('compiled-plain-signals'), [
					...inputs,
					{ ...source('signals/computations.ts'), bytesInOutput },
				]),
			/scalar caller retained general derived computation/,
		);
	}
	verifyBundleInputs(scenario('streamed-signal-results-bootstrap'), inputs);
	verifyBundleInputs(scenario('streamed-signal-results-bootstrap'), [
		...inputs,
		{ ...source('hydration/stream-receiver.ts'), bytesInOutput: 0 },
	]);
	for (const bytesInOutput of [undefined, 1]) {
		assert.throws(
			() =>
				verifyBundleInputs(scenario('streamed-signal-results-bootstrap'), [
					...inputs,
					{ ...source('hydration/stream-receiver.ts'), bytesInOutput },
				]),
			/result-only bootstrap retained DOM placement/,
		);
	}
});

// Evaluated declaration effects, diagnostics, and Promise/stream semantics stay
// in compiler/signal-declarations.test.ts; helper activation is a codegen metric.
test('scalar declarations select the bounded implementation only with a static proof', () => {
	for (const [callback, options, scalar] of [
		['() => null', '', true],
		['() => /pattern/', '', false],
		['() => -value()', '', true],
		['() => value() === other()', '', true],
		['() => `value:${value()}`', '', true],
		['() => value() ? 1 : 2', '', true],
		['() => value() ? 1 : other()', '', false],
		['() => value() + other()', '', true],
		['() => { const n = value(); return n + 1; }', '', true],
		['() => { const n = value(); if (n > 0) return n + 1; return 0; }', '', true],
		['() => { if (value()) throw other(); return 1; }', '', false],
		['() => ({ value: value() })', '', false],
		['() => [value()]', '', false],
		['() => String(value())', '', false],
		['() => (value() as string)', '', false],
		['async () => 1', '', false],
		['() => { "use strict"; return value(); }', '', false],
		['(context = undefined) => 1', '', false],
		['() => value()', ', {sync: true}', true],
		['() => value()', ', {key: "value", sync: true}', true],
		['() => 1', ', {key: "value"}', true],
		['async () => 1', ', {key: "value"}', false],
		['() => 1', ', {get key() { return "value"; }}', false],
		['() => 1', ', options', false],
		['() => 1', ', {get sync() { return true; }}', false],
		['({signal}) => 1', ', {sync: true}', false],
		['function* () { return 1; }', '', false],
	]) {
		for (const factory of ['derive$', 'signals.derived$']) {
			const candidate = `import {derived$ as derive$} from 'octane/signals';
import * as signals from 'octane/signals';
export const result$ = ${factory}(${callback}${options});`;
			for (const environment of ['client', 'server']) {
				for (const [extension, code] of [
					['tsrx', compile(candidate, '/src/proof.tsrx', { mode: environment }).code],
					['ts', slotHooks(candidate, '/src/proof.ts', { environment }).code],
				]) {
					const label = `${extension}/${environment}: ${factory}(${callback}${options})`;
					const helper = scalar
						? '__derivedScalarAt'
						: options
							? '__derivedOptionsAt'
							: '__derivedAt';
					assert.ok(code.includes(helper), `${label}: expected ${helper}`);
					assert.equal(code.includes('__derivedScalarAt'), scalar, label);
				}
			}
		}
	}
});

// Each module that renders native reads imports octane/signals and activates
// them itself (docs/signals.md). A .tsrx module that only declares signals must
// stay as renderer-free as the same declarations in a plain .ts module.
test('compiled .tsrx signal declarations stay renderer-free', async (t) => {
	const directory = path.resolve('packages/octane');
	const modules = {
		'state.tsrx': `import { signal$, derived$ } from 'octane/signals';
export const count$ = signal$(1);
export const double$ = derived$(() => count$.get() * 2);`,
		// A parameter default reads before the component body, so only the
		// reader module's own activation can collect it.
		'Reader.tsrx': `import 'octane/signals';
import { count$ } from './state.tsrx';
export function Reader({ value = count$.get() }) @{ <b>{value as number}</b> }`,
	};
	const bundle = async (entry) => {
		const result = await build({
			stdin: { contents: entry, resolveDir: directory },
			bundle: true,
			write: false,
			minify: true,
			metafile: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'tsrx-signal-modules',
					setup(plugin) {
						plugin.onResolve({ filter: /^\.\/(?:state|Reader)\.tsrx$/ }, ({ path: id }) => ({
							path: id.slice(2),
							namespace: 'tsrx-signal-modules',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'tsrx-signal-modules' }, ({ path: id }) => ({
							contents: compile(modules[id], path.join(directory, id), {
								mode: 'client',
								dev: false,
								hmr: false,
							}).code,
							loader: 'js',
							resolveDir: directory,
						}));
					},
				},
			],
		});
		return {
			api: await import(
				'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64')
			),
			resolved: Object.keys(result.metafile.inputs),
		};
	};
	const renderer =
		/packages\/octane\/src\/(?:runtime\.ts|runtime\/[^/]+\.ts|internal\/client\.ts)$/;
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});

	const standalone = await bundle(`import { count$, double$ } from './state.tsrx';
import { runWithSignalOwner, retireSignalOwnerIdentity } from 'octane/signals';
export function exercise() {
  const owner = { scopeKey: 'tsrx-declarations' };
  const read = (callback) => runWithSignalOwner(owner, callback);
  try {
    const initial = read(() => double$.get());
    read(() => count$.set(4));
    return [initial, read(() => double$.get())];
  } finally { retireSignalOwnerIdentity(owner); }
}`);
	assert.deepEqual(standalone.api.exercise(), [2, 8]);
	assert.deepEqual(
		standalone.resolved.filter((id) => renderer.test(id)),
		[],
		'Signal declarations reached the renderer.',
	);

	// Control: the documented reader import still activates native reads.
	const rendered = await bundle(`import { createRoot, flushSync } from 'octane';
import { Reader } from './Reader.tsrx';
export { count$ } from './state.tsrx';
export { flushSync };
export function mount(parent) { const root = createRoot(parent); root.render(Reader, {}); return root; }`);
	const host = window.document.createElement('div');
	window.document.body.append(host);
	const root = rendered.api.mount(host);
	try {
		assert.equal(host.textContent, '1');
		rendered.api.flushSync(() => rendered.api.count$.set(5));
		assert.equal(host.textContent, '5');
	} finally {
		root.unmount();
		host.remove();
	}
});

// Owner scopes the runtime creates serve compiled declarations. Only a scope an
// application creates exposes serialization, inspection and the imperative
// read/write methods, so createScope alone installs them.
test('compiled signal declarations omit the public Scope surface until createScope', async () => {
	const directory = path.resolve('packages/octane');
	const state = `import { signal$, derived$ } from 'octane/signals';
export const count$ = signal$(1);
export const double$ = derived$(() => count$.get() * 2);`;
	const bundle = async (entry) => {
		const result = await build({
			stdin: { contents: entry, resolveDir: directory },
			bundle: true,
			write: false,
			minify: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'tsrx-scope-state',
					setup(plugin) {
						plugin.onResolve({ filter: /^\.\/state\.tsrx$/ }, () => ({
							path: 'state.tsrx',
							namespace: 'tsrx-scope-state',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'tsrx-scope-state' }, () => ({
							contents: compile(state, path.join(directory, 'state.tsrx'), {
								mode: 'client',
								dev: false,
								hmr: false,
							}).code,
							loader: 'js',
							resolveDir: directory,
						}));
					},
				},
			],
		});
		const text = result.outputFiles[0].text;
		return {
			text,
			api: await import('data:text/javascript;base64,' + Buffer.from(text).toString('base64')),
		};
	};
	const owned = `import { count$, double$ } from './state.tsrx';
import { runWithSignalOwner, retireSignalOwnerIdentity } from 'octane/signals';
export function exercise() {
  const owner = { scopeKey: 'owner-scope-surface' };
  const read = (callback) => runWithSignalOwner(owner, callback);
  try {
    const initial = read(() => double$.get());
    read(() => count$.set(4));
    return [initial, read(() => double$.get())];
  } finally { retireSignalOwnerIdentity(owner); }
}`;
	// Inspection field names survive minification, so their absence shows the
	// public-only implementations were not retained.
	const publicSurface = /adoptionLeases|activeRequests/;

	const ownerOnly = await bundle(owned);
	assert.deepEqual(ownerOnly.api.exercise(), [2, 8]);
	assert.doesNotMatch(
		ownerOnly.text,
		publicSurface,
		'A program without createScope retained the public Scope surface.',
	);

	// Runtime-created owners reach application code through currentSignalOwner
	// and the public owner carrier. Each route, in its own program without
	// createScope, still hands out the whole Scope.
	const current =
		await bundle(`import { currentSignalOwner, derived$, runWithSignalOwner } from 'octane/signals';
export function probe() {
  const owner = { scopeKey: 'probe' };
  const selected$ = derived$(() => {
    const active = currentSignalOwner();
    return active && 'signal$' in active ? active.inspect().scopeKey : active?.scopeKey;
  }, { key: 'selection' });
  return runWithSignalOwner(owner, () => selected$.get());
}`);
	assert.equal(current.api.probe(), 'probe');
	const carried =
		await bundle(`import { derived$, installSignalOwnerEnvironment, runWithSignalOwner } from 'octane/signals';
export function probe() {
  const seen = [];
  let active = null;
  const enter = (owner, callback) => {
    const previous = active;
    active = owner;
    try { return callback(); } finally { active = previous; }
  };
  const restore = installSignalOwnerEnvironment({
    current: () => active,
    run(owner, callback) {
      if ('signal$' in owner) seen.push(owner.inspect().scopeKey);
      return enter(owner, callback);
    },
    capture: (owner) => (callback) => enter(owner, callback),
  });
  try {
    const value$ = derived$(() => 1, { key: 'carried-value' });
    runWithSignalOwner({ scopeKey: 'carried' }, () => value$.get());
    return seen;
  } finally { restore(); }
}`);
	assert.deepEqual(carried.api.probe(), ['carried']);

	// Control: one createScope call installs the whole surface, and the owner
	// scopes the runtime creates keep working before and after it does.
	const withScope = await bundle(`${owned}
import { createScope } from 'octane/signals';
export function publicScope() {
  const scope = createScope({ scopeKey: 'public-scope-surface', debug: { traceLimit: 4 } });
  try {
    const value$ = scope.signal$('value', 2);
    const doubled$ = scope.derived$('doubled', () => scope.get(value$) * 2);
    scope.action(() => scope.set(value$, (value) => value + 1))();
    scope.batch(() => scope.set(value$, (value) => value + 1));
    return {
      doubled: scope.get(doubled$),
      pending: scope.isPending(() => scope.get(doubled$)),
      seed: scope.serialize(),
      inspection: scope.inspect(),
    };
  } finally { scope.dispose(); }
}`);
	assert.match(withScope.text, publicSurface);
	assert.deepEqual(withScope.api.exercise(), [2, 8]);
	const result = withScope.api.publicScope();
	assert.equal(result.doubled, 8);
	assert.equal(result.pending, false);
	assert.equal(result.seed.scopeKey, 'public-scope-surface');
	assert.deepEqual(
		result.seed.entries.map((entry) => entry.key),
		['value', 'doubled'],
	);
	assert.deepEqual(
		result.inspection.nodes.map((node) => [node.key, node.status]),
		[
			['value', 'ready'],
			['doubled', 'ready'],
		],
	);
	assert.ok(result.inspection.trace.length > 0 && result.inspection.trace.length <= 4);
	assert.deepEqual(withScope.api.exercise(), [2, 8]);
});

test('compiled structural adoption costs only its selected implementation', async (t) => {
	const directory = import.meta.dirname;
	const filename = path.join(directory, 'structural-boundary.tsrx');
	const request = './structural-boundary.tsrx?octane-bindings=View';
	const view = `export function View(props) @{ 'use dom bindings';
 <section title={props.title}>
  <button type="button" onClick={props.onClick}>{props.label as string}</button>
  @if (props.expanded) { <p>{props.detail as string}</p> } @else { <span>Closed</span> }
 </section>
}`;
	const options = { dev: false, hmr: false };
	const descriptor = compile(view, filename + '?octane-bindings=View', {
		...options,
		mode: 'client',
	}).code;
	const bundle = async (entry, mode = 'client') => {
		const result = await build({
			stdin: {
				contents: compile(entry, path.join(directory, 'structural-entry.tsrx'), {
					...options,
					mode,
				}).code,
				resolveDir: directory,
			},
			bundle: true,
			metafile: true,
			write: false,
			minify: true,
			treeShaking: true,
			format: 'esm',
			platform: mode === 'server' ? 'node' : 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'structural-boundary-fixture',
					setup(plugin) {
						plugin.onResolve({ filter: /structural-boundary\.tsrx(?:\?.*)?$/ }, (args) => ({
							path: path.resolve(args.resolveDir, args.path),
							namespace: 'structural-boundary',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'structural-boundary' }, ({ path: id }) => ({
							contents: id.includes('?')
								? descriptor
								: compile(view, filename, { ...options, mode }).code,
							loader: 'js',
							resolveDir: directory,
						}));
					},
				},
			],
		});
		if (mode === 'client') {
			assert.ok(
				!Object.keys(result.metafile.inputs).some((name) =>
					/packages\/octane\/src\/(?:runtime(?:\.server)?\.ts|runtime\/[^/]+\.ts|signals\/(?:engine|graph|facade)\.ts)$/.test(
						name,
					),
				),
				'An early binding artifact resolved the renderer or signal graph.',
			);
		}
		const code = result.outputFiles[0].text;
		return {
			api: await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')),
			gzip: gzipSync(code, { level: 9 }).length,
		};
	};
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	const server = await bundle(
		`import {View} from './structural-boundary.tsrx';
import {renderToString} from 'octane/server';
export function render(props) { return renderToString(View, props).html; }`,
		'server',
	);
	const selected = await bundle(
		`import view from '${request}';
export function activate(root, source, options) { return view.adopt(root, view, source, options); }`,
	);
	const publicEntry = await bundle(
		`import {adoptBindings} from 'octane/behavior';
import {View} from './structural-boundary.tsrx';
export function activate(root, source, options) { return adoptBindings(root, View, source, options); }`,
	);
	for (const { api } of [selected, publicEntry]) {
		let clicks = 0;
		let snapshot = {
			title: 'Initial',
			label: 'Send',
			detail: 'Details',
			expanded: false,
			onClick: () => clicks++,
		};
		const listeners = new Set();
		const source = {
			getSnapshot: () => snapshot,
			subscribe(notify) {
				listeners.add(notify);
				return () => listeners.delete(notify);
			},
		};
		const host = window.document.createElement('div');
		host.innerHTML = server.api.render(snapshot);
		window.document.body.append(host);
		const section = host.querySelector('section');
		const button = host.querySelector('button');
		const binding = api.activate(section, source);
		try {
			assert.equal(host.querySelector('section'), section);
			assert.equal(host.querySelector('button'), button);
			assert.equal(section.title, 'Initial');
			assert.equal(button.textContent, 'Send');
			assert.equal(host.querySelector('span').textContent, 'Closed');
			button.click();
			assert.equal(clicks, 1);
			snapshot = { ...snapshot, title: 'Updated', label: 'Stop', expanded: true };
			for (const notify of listeners) notify();
			assert.equal(host.querySelector('section'), section);
			assert.equal(host.querySelector('button'), button);
			assert.equal(section.title, 'Updated');
			assert.equal(button.textContent, 'Stop');
			assert.equal(host.querySelector('p').textContent, 'Details');
			assert.equal(host.querySelector('span'), null);
		} finally {
			binding.dispose();
		}
		assert.equal(listeners.size, 0);
		assert.equal(host.querySelector('button'), button);
		button.click();
		assert.equal(clicks, 1);
		host.remove();
	}
	// Compare the same compiled descriptor and runtime closure. Leave room for
	// minor lowering overhead, but not an additional unrelated adopter implementation.
	t.diagnostic(JSON.stringify({ selectedGzip: selected.gzip, publicGzip: publicEntry.gzip }));
	assert.ok(
		publicEntry.gzip / selected.gzip < 1.01,
		`Public structural adoption retained excess code: ${publicEntry.gzip}/${selected.gzip} gzip bytes`,
	);
});

// Islands read module-scope signals rather than props (#1514). A view with no
// props parameter must still adopt its real SSR output without the renderer.
test('zero-argument island views adopt module signals without the renderer', async (t) => {
	const directory = import.meta.dirname;
	const modules = {
		'zero-state.tsrx': `import { derived$, signal$ } from 'octane/signals';
export const count$ = signal$(1);
export const label$ = derived$(() => 'n=' + count$.get());
export function increment() { count$.set((n) => n + 1); }`,
		'zero-island.tsrx': `import { count$, increment, label$ } from './zero-state.tsrx';
export function Island() @{ 'use dom bindings';
 <section title={label$}><button type="button" onClick={increment}>{count$}</button></section>
}`,
		'zero-island.tsx': `/** @jsxImportSource octane */
import { count$, increment, label$ } from './zero-state.tsrx';
export function Island() { 'use dom bindings';
 return <section title={label$}><button type="button" onClick={increment}>{count$}</button></section>;
}`,
	};
	const options = { dev: false, hmr: false };
	const renderer =
		/packages\/octane\/src\/(?:runtime(?:\.server)?\.ts|runtime\/[^/]+\.ts|internal\/client\.ts)$/;
	const bundle = async (entry, mode = 'client') => {
		const result = await build({
			stdin: {
				contents: compile(entry, path.join(directory, 'zero-entry.tsrx'), { ...options, mode })
					.code,
				resolveDir: directory,
			},
			bundle: true,
			metafile: true,
			write: false,
			minify: true,
			treeShaking: true,
			format: 'esm',
			platform: mode === 'server' ? 'node' : 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'zero-argument-island',
					setup(plugin) {
						plugin.onResolve(
							{ filter: /zero-(?:state\.tsrx|island\.tsr?x)(?:\?.*)?$/ },
							(args) => ({
								path: path.resolve(args.resolveDir, args.path),
								namespace: 'zero-argument-island',
							}),
						);
						plugin.onLoad({ filter: /.*/, namespace: 'zero-argument-island' }, ({ path: id }) => ({
							// Compile the requested id, so a binding query selects its artifact.
							contents: compile(modules[path.basename(id.split('?')[0])], id, { ...options, mode })
								.code,
							loader: 'js',
							resolveDir: directory,
						}));
					},
				},
			],
		});
		const code = result.outputFiles[0].text;
		return {
			api: await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')),
			gzip: gzipSync(code, { level: 9 }).length,
			resolved: Object.keys(result.metafile.inputs),
		};
	};
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});

	// Each dialect gets its own bundles, so module state starts fresh.
	for (const extension of ['tsrx', 'tsx']) {
		const server = await bundle(
			`import { Island } from './zero-island.${extension}';
import { renderToString } from 'octane/server';
export function render() { return renderToString(Island, {}).html; }`,
			'server',
		);
		// Module declarations resolve to the document's cells, as on an island page.
		const island = await bundle(`import { adoptBindings } from 'octane/behavior';
import { count$ } from './zero-state.tsrx';
import { Island } from './zero-island.${extension}';
// A zero-argument view never reads its source snapshot.
const source = { getSnapshot: () => null, subscribe: () => () => {} };
export function activate(root) { return adoptBindings(root, Island, source); }
export function read() { return count$.get(); }
export function write(value) { count$.set(value); }`);
		assert.deepEqual(
			island.resolved.filter((id) => renderer.test(id)),
			[],
			`A zero-argument .${extension} island reached the renderer.`,
		);
		// Control: ordinary hydration of the same view does load the renderer, so the
		// check above cannot pass because the pattern stopped matching.
		const hydrated = await bundle(`import { hydrateRoot } from 'octane';
import { Island } from './zero-island.${extension}';
export function activate(container) { return hydrateRoot(container, Island, {}); }`);
		assert.ok(hydrated.resolved.some((id) => renderer.test(id)));
		t.diagnostic(
			JSON.stringify({ extension, islandGzip: island.gzip, hydratedGzip: hydrated.gzip }),
		);

		const host = window.document.createElement('div');
		host.innerHTML = server.api.render();
		window.document.body.append(host);
		const section = host.querySelector('section');
		const button = host.querySelector('button');
		assert.equal(section.title, 'n=1');
		assert.equal(button.textContent, '1');
		const binding = island.api.activate(section);
		try {
			assert.ok(host.querySelector('section') === section);
			assert.ok(host.querySelector('button') === button);
			button.click();
			assert.equal(island.api.read(), 2);
			assert.equal(section.title, 'n=2');
			assert.equal(button.textContent, '2');
			island.api.write(5);
			assert.equal(section.title, 'n=5');
			assert.equal(button.textContent, '5');
		} finally {
			binding.dispose();
		}
		// Disposal releases the handler and subscriptions but keeps the server nodes.
		button.click();
		assert.equal(island.api.read(), 5);
		island.api.write(7);
		assert.ok(host.querySelector('button') === button);
		assert.equal(button.textContent, '5');
		host.remove();
	}
});

// An independent island whose only child is a zero-argument binding view selects
// that view's program as its activator (#1514). Its chunk must not reach the
// renderer; the same island over an ordinary component still activates with it.
test('independent islands over binding views activate without the renderer', async (t) => {
	const directory = import.meta.dirname;
	const app = `import { Hydrate } from 'octane';
import { interaction } from 'octane/hydration';
import { Panel } from './island-panel.tsrx';
export function App() @{
 <main><Hydrate independent when={interaction()}><Panel /></Hydrate></main>
}`;
	const panel = (bindings) => `import { useLayoutEffect } from 'octane';
import { count$, increment, mounted } from './island-state.tsrx';
export function Panel() @{
 ${bindings ? "'use dom bindings';" : ''}
 useLayoutEffect(() => mounted(), []);
 <section>
  <button type="button" onClick={increment}>{count$}</button>
  @if (count$.get() > 2) { <p>many</p> }
 </section>
}`;
	const state = `import { signal$ } from 'octane/signals';
export const count$ = signal$(1);
export let activations = 0;
export function mounted() { activations++; }
export function increment() { count$.set((n) => n + 1); }`;
	const options = { dev: false, hmr: false };
	const renderer =
		/packages\/octane\/src\/(?:runtime(?:\.server)?\.ts|runtime\/[^/]+\.ts|internal\/client\.ts)$/;
	const bundle = async (entry, bindings, mode = 'client', appSource = app) => {
		const sources = {
			'island-app.tsrx': appSource,
			'island-panel.tsrx': panel(bindings),
			'island-state.tsrx': state,
		};
		const result = await build({
			stdin: {
				contents: compile(entry, path.join(directory, 'island-entry.tsrx'), { ...options, mode })
					.code,
				resolveDir: directory,
			},
			bundle: true,
			metafile: true,
			write: false,
			minify: true,
			treeShaking: true,
			format: 'esm',
			platform: mode === 'server' ? 'node' : 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'binding-island',
					setup(plugin) {
						plugin.onResolve({ filter: /island-(?:app|panel|state)\.tsrx(?:\?.*)?$/ }, (args) => ({
							path: path.resolve(args.resolveDir, args.path),
							namespace: 'binding-island',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'binding-island' }, ({ path: id }) => ({
							// Compile the requested id, so every island query selects its module.
							contents: compile(sources[path.basename(id.split('?')[0])], id, { ...options, mode })
								.code,
							loader: 'js',
							resolveDir: directory,
						}));
					},
				},
			],
		});
		const code = result.outputFiles[0].text;
		return {
			api: await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')),
			gzip: gzipSync(code, { level: 9 }).length,
			resolved: Object.keys(result.metafile.inputs),
			emitted: Object.entries(Object.values(result.metafile.outputs)[0].inputs)
				.filter(([, input]) => input.bytesInOutput > 0)
				.map(([name]) => name),
			text: code,
		};
	};
	const window = new Window();
	const globals = new Map();
	for (const name of [
		'window',
		'document',
		'Node',
		'Element',
		'HTMLElement',
		'Comment',
		'Text',
		'Event',
		'MouseEvent',
		'MutationObserver',
	]) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});

	const serverEntry = `import { App } from './island-app.tsrx';
import { renderToString } from 'octane/server';
export function render() {
 return renderToString(App, undefined, {
  independentHydration: { buildId: 'island', resolve: (moduleId) => ({ moduleId, styles: [] }) },
 }).html;
}`;
	const sizes = {};
	for (const bindings of [true, false]) {
		const server = await bundle(serverEntry, bindings, 'server');
		// The island chunk is exactly what the bootstrap loads for this boundary.
		const island = await bundle(
			`export { default } from './island-app.tsrx?octane-hydrate=0';
export { activations, count$ } from './island-state.tsrx';`,
			bindings,
		);
		const reached = island.resolved.filter((id) => renderer.test(id));
		if (bindings) assert.deepEqual(reached, [], 'A binding-view island reached the renderer.');
		// Control: the ordinary component's island still loads the renderer, so the
		// check above cannot pass because the pattern stopped matching.
		else assert.ok(reached.length > 0, 'An ordinary island did not load the renderer.');
		sizes[bindings ? 'binding' : 'renderer'] = island.gzip;

		const host = window.document.createElement('div');
		host.innerHTML = server.api.render();
		window.document.body.append(host);
		const element = host.querySelector('[data-octane-hydrate-id]');
		const sidecar = element.querySelector('script[data-octane-independent]');
		const manifest = JSON.parse(sidecar.textContent);
		sidecar.remove();
		const button = host.querySelector('button');
		assert.equal(button.textContent, '1');
		let hydrated = 0;
		const root = await island.api.default({
			element,
			manifest,
			captures: [],
			intents: [],
			hydrated: () => hydrated++,
		});
		try {
			assert.equal(island.api.activations, 1);
			assert.ok(host.querySelector('button') === button);
			button.click();
			button.click();
			assert.equal(island.api.count$.get(), 3);
			// The renderer control only proves activation; its commits are scheduled.
			if (bindings) {
				// A binding view commits during activation and announces it once.
				assert.equal(hydrated, 1);
				assert.equal(button.textContent, '3');
				assert.equal(host.querySelector('p')?.textContent, 'many');
			}
		} finally {
			root?.unmount();
		}
		host.remove();
	}
	t.diagnostic(JSON.stringify(sizes));
	// The shell never renders an independent island's children, so hosting one
	// must bring neither the renderer for arbitrary child values nor the Suspense
	// boundary an ordinary island's content renders in.
	await t.test('a hydrated shell hosts an island without child rendering or Suspense', async () => {
		const shell = app.replace(
			"import { Hydrate } from 'octane';",
			`import { Hydrate, hydrateRoot } from 'octane';
export function hydrate(container) {
 const root = hydrateRoot(container, App);
 return () => root.unmount();
}`,
		);
		const server = await bundle(serverEntry, true, 'server');
		// The shell's passive phase posts through a port that keeps Node alive.
		const channels = [];
		const HostMessageChannel = globalThis.MessageChannel;
		globalThis.MessageChannel = class extends HostMessageChannel {
			constructor() {
				super();
				channels.push(this);
			}
		};
		try {
			// Control: an authored fallback is an arbitrary child value, which the
			// general entry renders in the pending arm of its content's boundary.
			for (const fallback of [false, true]) {
				const client = await bundle(
					"export { hydrate } from './island-app.tsrx';",
					true,
					'client',
					fallback ? shell.replace('independent', 'independent fallback={null}') : shell,
				);
				assert.equal(
					client.emitted.some((id) => id.endsWith('/runtime/child-slots.ts')),
					fallback,
					`fallback: ${fallback}`,
				);
				// Every try slot records its `tryBody`, a field name minification keeps.
				assert.equal(client.text.includes('tryBody'), fallback, `fallback: ${fallback}`);
				const host = window.document.createElement('div');
				host.innerHTML = server.api.render();
				window.document.body.append(host);
				const button = host.querySelector('button');
				const unmount = client.api.hydrate(host);
				assert.ok(host.querySelector('button') === button);
				assert.equal(button.textContent, '1');
				unmount();
				assert.equal(host.childNodes.length, 0);
				host.remove();
				// The unmount commits in a microtask, which is where that port opens.
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
		} finally {
			globalThis.MessageChannel = HostMessageChannel;
			for (const channel of channels) {
				channel.port1.close();
				channel.port2.close();
			}
		}
	});
	await t.test('ordinary islands retain arbitrary child rendering only when used', async () => {
		for (const [value, needsChildSlots] of [
			['String(n) as string', false],
			['n', true],
		]) {
			const source = `import { Hydrate, useState } from 'octane';
import { interaction } from 'octane/hydration';
function Counter() @{
 const [n, set] = useState(0);
 <button onClick={() => set(n + 1)}>{${value}}</button>
}
export function App() @{ <Hydrate independent when={interaction()}><Counter /></Hydrate> }`;
			const island = await bundle(
				"export { default } from './island-app.tsrx?octane-hydrate=0';",
				false,
				'client',
				source,
			);
			assert.equal(
				island.emitted.some((id) => id.endsWith('/runtime/child-slots.ts')),
				needsChildSlots,
				value,
			);
		}
	});
});

test('list-free programs omit list costs while imported legacy lists remain live', async (t) => {
	const directory = path.resolve('packages/octane');
	const sources = {
		'OptionalList.tsrx': `import {ListChild} from './ListChild.tsrx';
export function OptionalList(props) @{ 'use dom bindings';
 <main title={props.label}>@if (props.shown) {
  <ListChild items={props.items} onClick={props.onClick}><strong>{props.label as string}</strong></ListChild>
 } @else { <i>Hidden</i> }</main>
}`,
		'ListChild.tsrx': `export function ListChild(props) @{ 'use dom bindings';
 <article>{props.children}@for (const item of props.items; key item.id) {
  <button data-row={item.id} onClick={() => props.onClick(item.id)}>{item.label as string}<input /></button>
 } @empty { <em>Empty</em> }</article>
}`,
		'ButtonChild.tsrx': `export function ButtonChild(props) @{ 'use dom bindings';
 <button onClick={props.onClick}>{props.label as string}</button>
}`,
		'ListFree.tsrx': `import {ButtonChild} from './ButtonChild.tsrx';
export function ListFree(props) @{ 'use dom bindings';
 <main title={props.label}><ButtonChild onClick={props.onClick} label={props.label} />
 @if (props.shown) { <strong>Shown</strong> } @else { <i>Hidden</i> }</main>
}`,
	};
	const legacy = (request) => `import current from ${JSON.stringify(request)};
import {__adoptBindingProgram, __mountBindingProgram} from 'octane/dom-binding-program';
export default {...current, list: undefined, adopt: __adoptBindingProgram, mount: __mountBindingProgram};`;
	const bundle = async (view, mode, dev, oldRoot = false, oldChild = false) => {
		const entry =
			mode === 'server'
				? `import {${view}} from './${view}.tsrx'; import {renderToString} from 'octane/server';
export function render(props) { return renderToString(${view}, props).html; }`
				: `import view from './${view}.tsrx?octane-bindings=${view}&octane-mount=1';
export function adopt(root, source, options) { return view.adopt(root, view, source, options); }
export function mount(root, source, options) { return view.mount(root, view, source, options); }`;
		const result = await build({
			stdin: { contents: entry, resolveDir: directory },
			bundle: true,
			write: false,
			minify: true,
			metafile: true,
			format: 'esm',
			platform: mode === 'server' ? 'node' : 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'optional-list-artifacts',
					setup(plugin) {
						plugin.onResolve(
							{ filter: /(?:OptionalList|ListChild|ListFree|ButtonChild)\.tsrx(?:\?.*)?$/ },
							({ path: id }) => ({ path: id, namespace: 'optional-list' }),
						);
						plugin.onLoad({ filter: /.*/, namespace: 'optional-list' }, ({ path: id }) => {
							const current = id.startsWith('current:');
							const request = current ? id.slice('current:'.length) : id;
							const name = path.basename(request.split('?')[0]);
							// A previous descriptor carried only its legacy entry, not a list field.
							// The compiler-created native plans themselves remain unchanged.
							const old = name === `${view}.tsrx` ? oldRoot : oldChild;
							return {
								contents:
									!current && old && request.includes('?')
										? legacy('current:' + request)
										: compile(sources[name], path.join(directory, request), {
												mode,
												dev,
												hmr: false,
											}).code,
								loader: 'js',
								resolveDir: directory,
							};
						});
					},
				},
			],
		});
		if (mode === 'client')
			assert.ok(
				!Object.keys(result.metafile.inputs).some((name) =>
					/packages\/octane\/src\/(?:runtime(?:\.server)?\.ts|runtime\/[^/]+\.ts|signals\/(?:engine|graph|facade)\.ts)$/.test(
						name,
					),
				),
				'A binding program reached the renderer or signal graph.',
			);
		const code = result.outputFiles[0].text;
		return {
			api: await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')),
			gzip: gzipSync(code, { level: 9 }).length,
		};
	};
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	for (const view of ['ListFree', 'OptionalList'])
		for (const dev of [false, true]) {
			const server = await bundle(view, 'server', dev);
			const variants =
				view === 'ListFree'
					? [
							[false, false],
							[true, false],
						]
					: [
							[false, false],
							[false, true],
							[true, false],
							[true, true],
						];
			const sizes = [];
			for (const [oldRoot, oldChild] of variants) {
				const client = await bundle(view, 'client', dev, oldRoot, oldChild);
				sizes.push(client.gzip);
				for (const adopt of [false, true])
					for (const shown of [false, true]) {
						const clicked = [];
						let snapshot = {
							label: 'First',
							shown,
							items: [
								{ id: 'a', label: 'A' },
								{ id: 'b', label: 'B' },
							],
							onClick: (id) => clicked.push(id),
						};
						const subscriptions = new Set();
						const source = {
							getSnapshot: () => snapshot,
							subscribe(notify) {
								subscriptions.add(notify);
								return () => subscriptions.delete(notify);
							},
						};
						const publish = (props) => {
							snapshot = { ...snapshot, ...props };
							for (const notify of subscriptions) notify();
						};
						const host = window.document.createElement('div');
						window.document.body.append(host);
						if (adopt) host.innerHTML = server.api.render(snapshot);
						const serverMain = host.querySelector('main');
						const controller = new AbortController();
						const handle = adopt
							? client.api.adopt(serverMain, source, { signal: controller.signal })
							: client.api.mount({ parent: host }, source, { signal: controller.signal });
						try {
							const main = host.querySelector('main');
							if (adopt) assert.equal(main, serverMain);
							publish({ shown: true, label: 'Next' });
							assert.equal(host.querySelector('main'), main);
							assert.equal(main.title, 'Next');
							if (view === 'ListFree') {
								assert.equal(host.querySelector('button').textContent, 'Next');
								assert.equal(host.querySelector('strong').textContent, 'Shown');
							} else {
								assert.equal(host.querySelector('strong').textContent, 'Next');
								const first = host.querySelector('[data-row="a"]');
								const input = first.querySelector('input');
								input.value = 'Native edit';
								publish({
									items: [
										{ id: 'b', label: 'Updated B' },
										{ id: 'c', label: 'C' },
										{ id: 'a', label: 'Updated A' },
									],
								});
								assert.equal(host.querySelectorAll('button')[2], first);
								assert.equal(first.querySelector('input'), input);
								assert.equal(input.value, 'Native edit');
								assert.deepEqual(
									[...host.querySelectorAll('button')].map((node) => node.textContent),
									['Updated B', 'C', 'Updated A'],
								);
								first.click();
								assert.deepEqual(clicked, ['a']);
								publish({ items: [] });
								assert.equal(host.querySelector('em').textContent, 'Empty');
								first.click();
								assert.deepEqual(clicked, ['a']);
								publish({ items: [{ id: 'a', label: 'Returned' }] });
								assert.notEqual(host.querySelector('button'), first);
								const before = host.innerHTML;
								assert.throws(
									() =>
										publish({
											items: [
												{ id: 'a', label: 'Wrong' },
												{ id: 'a', label: 'Duplicate' },
											],
										}),
									// Production bundle: the framework error is the catalog code, not English.
									/Minified Octane error #301;/,
								);
								assert.equal(host.innerHTML, before);
								assert.equal(subscriptions.size, 0);
							}
							const button = host.querySelector('button');
							const count = clicked.length;
							controller.abort();
							assert.equal(subscriptions.size, 0);
							button.click();
							assert.equal(clicked.length, count);
						} finally {
							handle.dispose();
							host.remove();
						}
					}
			}
			if (!dev) {
				t.diagnostic(JSON.stringify({ view, selectedGzip: sizes[0], legacyGzip: sizes.at(-1) }));
				assert.ok(
					sizes[0] / sizes.at(-1) < (view === 'ListFree' ? 0.985 : 1.02),
					`${view} selected/legacy gzip ratio: ${sizes[0]}/${sizes.at(-1)}`,
				);
			}
		}
});

test('simple programs omit advanced host costs while imported older hosts remain live', async (t) => {
	const directory = path.resolve('packages/octane');
	const sources = {
		'SimpleHost.tsrx': `export function SimpleHost(props) @{ 'use dom bindings';
 <main class={props.classes} style={props.style}><button onClick={props.onClick}>{props.label as string}</button>
 @if (props.shown) { <strong>Shown</strong> } @else { <i>Hidden</i> }</main>
}`,
		'HostParent.tsrx': `import {HostChild} from './HostChild.tsrx';
export function HostParent(props) @{ 'use dom bindings'; <main>
 <HostChild value={props.label} height$={props.height} classes={props.classes} onClick={props.onClick} />
 <HostChild value="Second" height$={8} classes="second" onClick={props.onClick} />
 @if (props.shown) { <HostChild value="Third" height$={props.height} classes={props.classes} onClick={props.onClick} /> }
 @else { <i>Hidden</i> }</main>
}`,
		'HostChild.tsrx': `import {unbound} from 'octane/behavior'; import * as stylex from 'binding-styles';
const styles = stylex.create({size: height => ({className: height == null ? 'empty' : 'sized', style: {height}})});
export function HostChild(props) @{ 'use dom bindings'; <article>
 <input value={props.value}/><select defaultValue="b"><option value="a">A</option><option value="b">B</option></select>
 <span class={[unbound('external'), props.classes]}>Class</span>
 <div sx={styles.size(props.height$)}><input /></div><button onClick={props.onClick}>Go</button>
</article> }`,
	};
	const bundle = async (view, mode, dev, oldRoot = false, oldChild = false) => {
		const entry =
			mode === 'server'
				? `import {${view}} from './${view}.tsrx'; import {renderToString} from 'octane/server';
export function render(props) { return renderToString(${view}, props).html; }`
				: `import view from './${view}.tsrx?octane-bindings=${view}&octane-mount=1';
export function adopt(root, source, options) { return view.adopt(root, view, source, options); }
export function mount(root, source, options) { return view.mount(root, view, source, options); }`;
		const result = await build({
			stdin: { contents: entry, resolveDir: directory },
			bundle: true,
			write: false,
			minify: true,
			metafile: true,
			format: 'esm',
			platform: mode === 'server' ? 'node' : 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'optional-host-artifacts',
					setup(plugin) {
						plugin.onResolve(
							{ filter: /(?:SimpleHost|HostParent|HostChild)\.tsrx(?:\?.*)?$/ },
							({ path: id }) => ({ path: id, namespace: 'optional-host' }),
						);
						plugin.onResolve({ filter: /^binding-styles$/ }, () => ({
							path: 'binding-styles',
							namespace: 'host-styles',
						}));
						// The adapter's compiled object contract; no CSS generation is measured here.
						plugin.onLoad({ filter: /.*/, namespace: 'host-styles' }, () => ({
							contents:
								'export const create = value => value; export const props = value => value;',
							loader: 'js',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'optional-host' }, ({ path: id }) => {
							const current = id.startsWith('current:');
							const request = current ? id.slice('current:'.length) : id;
							const name = path.basename(request.split('?')[0]);
							const old = name === `${view}.tsrx` ? oldRoot : oldChild;
							return {
								contents:
									!current && old && request.includes('?')
										? `import current from ${JSON.stringify('current:' + request)};
import {__adoptSelectedBindingProgram, __mountSelectedBindingProgram} from 'octane/dom-binding-program';
export default {...current, hostOperations: undefined, adopt: __adoptSelectedBindingProgram, mount: __mountSelectedBindingProgram};`
										: compile(sources[name], path.join(directory, request), {
												mode,
												dev,
												hmr: false,
												knownAttributeSpreads: [
													{
														source: 'binding-styles',
														imported: '*',
														members: ['props'],
														fields: ['className', 'style'],
														style: 'object',
														jsxAttribute: 'sx',
													},
												],
											}).code,
								loader: 'js',
								resolveDir: directory,
							};
						});
					},
				},
			],
		});
		if (mode === 'client')
			assert.ok(
				!Object.keys(result.metafile.inputs).some((id) =>
					/packages\/octane\/src\/(?:runtime(?:\.server)?\.ts|runtime\/[^/]+\.ts|signals\/(?:engine|graph|facade)\.ts)$/.test(
						id,
					),
				),
				'Host bindings reached the renderer or signal graph.',
			);
		const code = result.outputFiles[0].text;
		return {
			api: await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')),
			gzip: gzipSync(code, { level: 9 }).length,
		};
	};
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	for (const view of ['SimpleHost', 'HostParent'])
		for (const dev of [false, true]) {
			const server = await bundle(view, 'server', dev);
			const variants =
				view === 'SimpleHost'
					? [
							[false, false],
							[true, false],
						]
					: [
							[false, false],
							[false, true],
							[true, false],
							[true, true],
						];
			const sizes = [];
			for (const [oldRoot, oldChild] of variants) {
				const client = await bundle(view, 'client', dev, oldRoot, oldChild);
				sizes.push(client.gzip);
				for (const adopt of [false, true])
					for (const shown of [false, true]) {
						let clicks = 0;
						let snapshot = {
							label: 'First',
							classes: 'primary',
							style: { height: 2 },
							height: 2,
							shown,
							onClick: () => clicks++,
						};
						const listeners = new Set();
						const source = {
							getSnapshot: () => snapshot,
							subscribe(notify) {
								listeners.add(notify);
								return () => listeners.delete(notify);
							},
						};
						const publish = (props) => {
							snapshot = { ...snapshot, ...props };
							for (const notify of listeners) notify();
						};
						const host = window.document.createElement('div');
						window.document.body.append(host);
						if (adopt) host.innerHTML = server.api.render(snapshot);
						const serverMain = host.querySelector('main');
						const controller = new AbortController();
						const handle = adopt
							? client.api.adopt(serverMain, source, { signal: controller.signal })
							: client.api.mount({ parent: host }, source, { signal: controller.signal });
						try {
							const main = host.querySelector('main');
							const first = host.querySelector('article');
							if (adopt) assert.equal(main, serverMain);
							if (first) {
								assert.equal(first.querySelector('input').value, 'First');
								assert.equal(first.querySelector('select').value, 'b');
								assert.equal(first.querySelector('span').className, 'external primary');
								assert.equal(first.querySelector('div').style.height, '2px');
							}
							host.querySelector('button').click();
							assert.equal(clicks, 1);
							publish({
								label: 'Updated',
								height: 3,
								style: { height: 3 },
								classes: 'changed',
								shown: true,
							});
							assert.equal(host.querySelector('main'), main);
							if (view === 'SimpleHost') {
								assert.equal(main.className, 'changed');
								assert.equal(main.style.height, '3px');
								assert.equal(host.querySelector('button').textContent, 'Updated');
								assert.equal(host.querySelector('strong').textContent, 'Shown');
							} else {
								assert.equal(host.querySelector('article'), first);
								assert.deepEqual(
									[...host.querySelectorAll('article > input')].map((node) => node.value),
									['Updated', 'Second', 'Third'],
								);
								assert.deepEqual(
									[...host.querySelectorAll('article > div')].map((node) => node.style.height),
									['3px', '8px', '3px'],
								);
								assert.equal(first.querySelector('span').className, 'external changed');
								const retired = host.querySelectorAll('article')[2];
								publish({ shown: false });
								retired.querySelector('button').click();
								assert.equal(clicks, 1);
								publish({ shown: true });
								assert.notEqual(host.querySelectorAll('article')[2], retired);
							}
							controller.abort();
							assert.equal(listeners.size, 0);
							host.querySelector('button').click();
							assert.equal(clicks, 1);
							const html = host.innerHTML;
							publish({ label: 'Disposed' });
							assert.equal(host.innerHTML, html);
						} finally {
							handle.dispose();
							host.remove();
						}
					}
			}
			if (!dev) {
				t.diagnostic(
					JSON.stringify({ view, selectedGzip: sizes[0], compatibilityGzip: sizes.at(-1) }),
				);
				assert.ok(sizes[0] / sizes.at(-1) < (view === 'SimpleHost' ? 0.95 : 1.02));
			}
		}
});

const fixedBindingBundleOptions = {
	bundle: true,
	write: false,
	minify: true,
	metafile: true,
	format: 'esm',
	platform: 'browser',
	target: 'es2022',
	legalComments: 'none',
	tsconfigRaw: { compilerOptions: {} },
	define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
};

// A whole-view lease needs these tokens, but none of the other machinery in
// their modules. Keep the lease-free cohort at zero and calibrate the leased
// cohort against a bundle importing only the exact protocol exports.
const fixedBindingHandoffTokens = [
	['stream-protocol', ['STREAM_SCRIPT_ATTR', 'SUSPENSE_SCRIPT_ATTR']],
	['signals/native-read-seeds', ['NATIVE_SIGNAL_SEED_ATTR']],
	['signals/control-handoff', ['BINDING_HANDOFF']],
];
function fixedBindingRetainedCode(result) {
	const inputs = Object.entries(Object.values(result.metafile.outputs)[0].inputs);
	return {
		handoff: fixedBindingHandoffTokens.map(
			([module]) =>
				inputs.find(([id]) => id.replaceAll('\\', '/').endsWith(`/src/${module}.ts`))?.[1]
					.bytesInOutput ?? 0,
		),
		rich: inputs
			.filter(
				([id, input]) =>
					input.bytesInOutput > 0 &&
					/\/src\/dom-binding-(?:classes|controls|island|program|projections|styles)\.ts$/.test(
						id.replaceAll('\\', '/'),
					),
			)
			.map(([id]) => id),
	};
}
let fixedBindingTokenReference;
async function assertOnlyFixedBindingHandoffTokens(actual, directory, label) {
	const reference = await (fixedBindingTokenReference ??= build({
		...fixedBindingBundleOptions,
		stdin: {
			contents: fixedBindingHandoffTokens
				.map(([module, names]) => `export {${names.join(',')}} from './src/${module}.js';`)
				.join('\n'),
			resolveDir: directory,
		},
	}).then((result) => fixedBindingRetainedCode(result).handoff));
	for (let index = 0; index < fixedBindingHandoffTokens.length; index++) {
		const [module, names] = fixedBindingHandoffTokens[index];
		assert.ok(reference[index] > 0, `${module}: missing token reference`);
		// A larger minified bundle can assign each token an identifier up to two
		// bytes longer than in the isolated reference.
		assert.ok(
			actual[index] > 0 && actual[index] <= reference[index] + 2 * names.length,
			`${label}: ${module} retained ${actual[index]} bytes; tokens alone retained ${reference[index]}`,
		);
	}
}

test('fixed scalar views preserve adoption boundaries across handoff capabilities', async (t) => {
	const directory = path.resolve('packages/octane');
	const views = {
		// Every channel is a fixed scalar: attr, boolean, aria, class and text.
		Scalar: `import { unbound } from 'octane/behavior';
export function Scalar(props) @{ 'use dom bindings';
 <button type={props.type} disabled={props.disabled} aria-label={props.label} class={props.classes}
  hidden={unbound(props.initiallyHidden)}>
  <span hidden={!props.showStatus}><b>{props.status as string}</b></span>
 </button>
}`,
		// A URL channel selects the scalar adopter with the artifact's sanitizer.
		Link: `export function Link(props) @{ 'use dom bindings';
 <a href={props.href} class={props.classes}><b>{props.status as string}</b></a>
}`,
		// External ownership rules out a whole-view lease without disabling URLs.
		LinkExternal: `import { unbound } from 'octane/behavior';
export function LinkExternal(props) @{ 'use dom bindings';
 <a href={props.href} class={props.classes} aria-current={unbound(props.current)}><b>{props.status as string}</b></a>
}`,
	};
	const sanitizer = /\/src\/sanitize-url\.js$/;
	const bundle = async (view, mode, legacy = false, mount = false) => {
		const entry =
			mode === 'server'
				? `import {${view}} from './${view}.tsrx'; import {renderToString} from 'octane/server';
export function render(props) { return renderToString(${view}, props).html; }`
				: `import view from './${view}.tsrx?octane-bindings=${view}${mount ? '&octane-mount=1' : ''}';
export function adopt(root, source, options) { return view.adopt(root, view, source, options); }`;
		const result = await build({
			...fixedBindingBundleOptions,
			stdin: { contents: entry, resolveDir: directory },
			platform: mode === 'server' ? 'node' : 'browser',
			plugins: [
				{
					name: 'fixed-scalar-artifacts',
					setup(plugin) {
						plugin.onResolve(
							{ filter: /(?:Scalar|Link|LinkExternal)\.tsrx(?:\?.*)?$/ },
							({ path: id }) => ({
								path: id,
								namespace: 'fixed-scalar',
							}),
						);
						plugin.onLoad({ filter: /.*/, namespace: 'fixed-scalar' }, ({ path: id }) => {
							const current = id.startsWith('current:');
							const request = current ? id.slice('current:'.length) : id;
							// Earlier compiler output imported the general adopter for every
							// fixed view, and it remains the compatibility entry for them.
							return {
								contents:
									!current && legacy && request.includes('?')
										? `import current from ${JSON.stringify('current:' + request)};
import {__adoptBindings} from 'octane/dom-bindings';
export default {...current, ${mount ? 'adoptScalar' : 'adopt'}: __adoptBindings};`
										: compile(
												views[path.basename(request.split('?')[0], '.tsrx')],
												path.join(directory, request),
												{ mode, dev: false, hmr: false },
											).code,
								loader: 'js',
								resolveDir: directory,
							};
						});
					},
				},
			],
		});
		const code = result.outputFiles[0].text;
		const [output] = Object.values(result.metafile.outputs);
		return {
			api: await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')),
			gzip: gzipSync(code, { level: 9 }).length,
			resolved: Object.keys(result.metafile.inputs),
			retained: fixedBindingRetainedCode(result),
			sanitizerBytes: Object.entries(output.inputs)
				.filter(([id]) => sanitizer.test(id.replaceAll('\\', '/')))
				.reduce((total, [, input]) => total + input.bytesInOutput, 0),
		};
	};
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	// Adopt server output, publish every channel, then release. Return the
	// observable DOM trace so both adopters can be compared exactly.
	const exercise = (server, client, props, updates) => {
		const host = window.document.createElement('div');
		window.document.body.append(host);
		host.innerHTML = server.api.render(props);
		const root = host.firstElementChild;
		const text = host.querySelector('b').firstChild;
		let snapshot = props;
		const listeners = new Set();
		const controller = new AbortController();
		const handle = client.api.adopt(
			root,
			{
				getSnapshot: () => snapshot,
				subscribe(notify) {
					listeners.add(notify);
					return () => listeners.delete(notify);
				},
			},
			{ signal: controller.signal },
		);
		const trace = [host.innerHTML];
		try {
			for (const update of updates) {
				snapshot = { ...snapshot, ...update };
				for (const notify of [...listeners]) notify();
				// Identity checks avoid assert's deep inspection of DOM graphs.
				assert.ok(host.firstElementChild === root, 'the adopted root was replaced');
				assert.ok(host.querySelector('b').firstChild === text, 'the text node was replaced');
				trace.push(host.innerHTML);
			}
			if ('current' in props)
				assert.equal(
					root.getAttribute('aria-current'),
					props.current,
					'the external owner was replaced',
				);
			controller.abort();
			assert.equal(listeners.size, 0);
			snapshot = { ...snapshot, status: 'After abort' };
			trace.push(host.innerHTML);
		} finally {
			handle.dispose();
			host.remove();
		}
		return trace;
	};
	const cases = {
		Scalar: [
			{
				type: 'submit',
				disabled: false,
				label: 'Send',
				classes: 'ready',
				initiallyHidden: false,
				showStatus: false,
				status: 'Idle',
			},
			[
				{ type: 'button', disabled: true, label: 'Stop', classes: ['busy', false && 'x'] },
				{ showStatus: true, status: 'Sending <draft> & more' },
				{ disabled: false, label: null, classes: null, status: 0 },
			],
		],
		Link: [
			{ href: '/start', classes: 'nav', status: 'Start' },
			[
				{ href: 'javascript:alert(1)', status: 'Blocked' },
				{ href: '/next', classes: null },
			],
		],
		LinkExternal: [
			{ href: '/start', classes: 'nav', status: 'Start', current: 'page' },
			[
				{ href: 'javascript:alert(1)', status: 'Blocked', current: 'step' },
				{ href: '/next', classes: null },
			],
		],
	};
	for (const [view, [props, updates]] of Object.entries(cases)) {
		const server = await bundle(view, 'server');
		let adoptOnly;
		for (const mount of [false, true]) {
			const selected = await bundle(view, 'client', false, mount);
			const legacy = await bundle(view, 'client', true, mount);
			for (const client of [selected, legacy])
				assert.ok(
					!client.resolved.some((id) =>
						/packages\/octane\/src\/(?:runtime(?:\.server)?\.ts|runtime\/[^/]+\.ts|signals\/(?:engine|graph|facade)\.ts)$/.test(
							id,
						),
					),
					`${view}: fixed bindings reached the renderer or signal graph`,
				);
			const trace = exercise(server, selected, props, updates);
			assert.deepEqual(
				trace,
				exercise(server, legacy, props, updates),
				`${view}: selected and general adopters diverged`,
			);
			assert.ok(
				legacy.retained.handoff.some(Boolean),
				`${view}: the general adopter control lost its leaves`,
			);
			// A mountable artifact's structural program writes these channels itself.
			if (!mount) {
				adoptOnly = { selected, trace };
				assert.deepEqual(
					selected.retained.rich,
					[],
					`${view}: adoption retained an unrelated binding capability`,
				);
				if (view === 'Link') {
					await assertOnlyFixedBindingHandoffTokens(selected.retained.handoff, directory, view);
					assert.ok(!selected.resolved.some((id) => /\/src\/dom-binding-program\.ts$/.test(id)));
				} else
					assert.ok(
						selected.retained.handoff.every((bytes) => bytes === 0),
						`${view}: lease-free adoption retained handoff code`,
					);
				if (view.startsWith('Link'))
					assert.ok(selected.sanitizerBytes > 0, 'URL views must keep URL sanitization');
				else assert.equal(selected.sanitizerBytes, 0, 'A URL-free view loaded URL sanitization');
			} else if (view === 'Link') {
				assert.deepEqual(trace, adoptOnly.trace, 'mount-capable and adopt-only artifacts diverged');
				assert.ok(selected.retained.rich.some((id) => /\/src\/dom-binding-program\.ts$/.test(id)));
				assert.ok(
					adoptOnly.selected.gzip / selected.gzip < 0.65,
					`${view}: adopt-only/mount-capable gzip ratio: ${adoptOnly.selected.gzip}/${selected.gzip}`,
				);
			}
			t.diagnostic(
				JSON.stringify({ view, mount, selectedGzip: selected.gzip, generalGzip: legacy.gzip }),
			);
			// Only lease-free adoption is expected to omit the general lifetime.
			if (view !== 'Link')
				assert.ok(
					selected.gzip / legacy.gzip < (mount ? 0.88 : view === 'LinkExternal' ? 0.65 : 0.6),
					`${view}: selected/general gzip ratio: ${selected.gzip}/${legacy.gzip}`,
				);
		}
	}
});

// Casting handle text to `string` or `number` is how a signal-backed fixed view
// stays on the scalar adopter, so its server output must be the text that the
// selected artifact binds. Each view's control drops the casts: a bare handle
// is a renderable hole, which selects the structural program the cast avoids.
test('handle text casts preserve scalar adoption and whole-view handoff', async (t) => {
	const directory = path.resolve('packages/octane');
	const state = `import { signal$, derived$ } from 'octane/signals';
export const count$ = signal$(1);
export const label$ = derived$(() => 'n=' + count$.get());`;
	const views = {
		Count: '<p title={props.title}>{count$ as number}</p>',
		CountExternal: '<p title={unbound(props.title)}>{count$ as number}</p>',
		Label: '<p title={props.title}>{label$ as number}</p>',
		Nested: '<p title={props.title}><b>{count$ as number}</b><i>{label$ as number}</i></p>',
	};
	const expected = {
		Count: ['1', '7'],
		CountExternal: ['1', '7'],
		Label: ['n=1', 'n=7'],
		Nested: ['1n=1', '7n=7'],
	};
	const markup = (name) =>
		name.endsWith('Bare')
			? views[name.slice(0, -'Bare'.length)].replaceAll(' as number', '')
			: views[name];
	const program = /\/src\/dom-binding-program\.ts$/;
	const bundle = async (view, mode, legacy = false) => {
		const entry =
			mode === 'server'
				? `import {View} from './${view}.tsrx'; import {renderToString} from 'octane/server';
export function render(props) { return renderToString(View, props).html; }`
				: `import view from './${view}.tsrx?octane-bindings=View';
export { count$ } from './state.tsrx';
export function adopt(root, source) { return view.adopt(root, view, source); }`;
		const result = await build({
			...fixedBindingBundleOptions,
			stdin: { contents: entry, resolveDir: directory },
			platform: mode === 'server' ? 'node' : 'browser',
			plugins: [
				{
					name: 'handle-cast-artifacts',
					setup(plugin) {
						plugin.onResolve({ filter: /^\.\/\w+\.tsrx(?:\?.*)?$/ }, ({ path: id }) => ({
							path: id,
							namespace: 'handle-cast',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'handle-cast' }, ({ path: id }) => {
							const current = id.startsWith('current:');
							const request = current ? id.slice('current:'.length) : id;
							const name = path.basename(request.split('?')[0], '.tsrx');
							return {
								// The general adopter remains the compatibility entry for
								// every fixed view, so it is the positive control.
								contents:
									!current && legacy && request.includes('?')
										? `import current from ${JSON.stringify('current:' + request)};
import {__adoptBindings} from 'octane/dom-bindings';
export default {...current, adopt: __adoptBindings};`
										: compile(
												name === 'state'
													? state
													: `${name.startsWith('CountExternal') ? "import { unbound } from 'octane/behavior';" : ''}
import { count$, label$ } from './state.tsrx';
export function View(props) @{ 'use dom bindings'; ${markup(name)} }`,
												path.join(directory, request),
												{ mode, dev: false, hmr: false },
											).code,
								loader: 'js',
								resolveDir: directory,
							};
						});
						plugin.onResolve({ filter: /^current:/ }, ({ path: id }) => ({
							path: id,
							namespace: 'handle-cast',
						}));
					},
				},
			],
		});
		const code = result.outputFiles[0].text;
		return {
			api: await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')),
			gzip: gzipSync(code, { level: 9 }).length,
			resolved: Object.keys(result.metafile.inputs).map((id) => id.replaceAll('\\', '/')),
			retained: fixedBindingRetainedCode(result),
		};
	};
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	// Adopt real server output, then update the handle. Every bundle carries its
	// own signal document, so each adoption starts from the declared value.
	const exercise = (view, server, client) => {
		const host = window.document.createElement('div');
		window.document.body.append(host);
		host.innerHTML = server.api.render({ title: 'Count' });
		const root = host.firstElementChild;
		const texts = [];
		const walker = window.document.createTreeWalker(root, 4);
		while (walker.nextNode()) texts.push(walker.currentNode);
		const handle = client.api.adopt(root, {
			getSnapshot: () => ({ title: view === 'CountExternal' ? 'Source update' : 'Count' }),
			subscribe: () => () => {},
		});
		try {
			assert.equal(root.textContent, expected[view][0], `${view}: initial text`);
			client.api.count$.set(7);
			assert.equal(root.textContent, expected[view][1], `${view}: updated text`);
			if (view === 'CountExternal')
				assert.equal(root.title, 'Count', 'the external owner was replaced');
			// Identity checks avoid assert's deep inspection of DOM graphs.
			assert.ok(host.firstElementChild === root, `${view}: the adopted root was replaced`);
			const after = window.document.createTreeWalker(root, 4);
			for (const text of texts) {
				assert.ok(after.nextNode() && after.currentNode === text, `${view}: a text node changed`);
			}
		} finally {
			handle.dispose();
			host.remove();
		}
	};
	for (const view of Object.keys(views)) {
		const server = await bundle(view, 'server');
		const selected = await bundle(view, 'client');
		const legacy = await bundle(view, 'client', true);
		const bare = await bundle(view + 'Bare', 'client');
		exercise(view, server, selected);
		exercise(view, server, legacy);
		exercise(view, await bundle(view + 'Bare', 'server'), bare);
		assert.ok(
			bare.retained.rich.some((id) => program.test(id)),
			`${view}: the bare-handle control no longer selects the structural program`,
		);
		assert.ok(
			!selected.resolved.some((id) => program.test(id)),
			`${view}: a cast handle selected the structural program`,
		);
		assert.ok(
			legacy.retained.handoff.some(Boolean),
			`${view}: the general adopter control lost its leaves`,
		);
		assert.deepEqual(
			selected.retained.rich,
			[],
			`${view}: adoption retained an unrelated binding capability`,
		);
		if (view === 'CountExternal')
			assert.ok(
				selected.retained.handoff.every((bytes) => bytes === 0),
				`${view}: lease-free adoption retained handoff code`,
			);
		else await assertOnlyFixedBindingHandoffTokens(selected.retained.handoff, directory, view);
		t.diagnostic(
			JSON.stringify({
				view,
				selectedGzip: selected.gzip,
				generalGzip: legacy.gzip,
				bareGzip: bare.gzip,
			}),
		);
		// The lease-free cast retains the original scalar margin. Closed views
		// keep the handoff capability while still avoiding the structural program.
		assert.ok(
			selected.gzip / bare.gzip < (view === 'CountExternal' ? 0.82 : 0.88),
			`${view}: cast/bare gzip ratio: ${selected.gzip}/${bare.gzip}`,
		);
	}
});

test('early whole-style bindings exclude later renderer attribute tables', async (t) => {
	const directory = await mkdtemp(path.join(tmpdir(), 'octane-style-boundary-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const entries = {
		early: `export { __createBindingStyles, __normalizeBindingStyle } from 'octane/dom-binding-styles';`,
		renderer: `export { createRoot, createElement, flushSync } from 'octane';`,
	};
	const bundle = async (broad) => {
		const outdir = path.join(directory, broad ? 'broad' : 'selected');
		const result = await build({
			entryPoints: Object.fromEntries(
				Object.keys(entries).map((name) => [name, `style-boundary:${name}`]),
			),
			outdir,
			outExtension: { '.js': '.mjs' },
			bundle: true,
			splitting: true,
			write: true,
			minify: true,
			metafile: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'style-boundary',
					setup(plugin) {
						plugin.onResolve({ filter: /^style-boundary:/ }, ({ path: id }) => ({
							path: id.slice('style-boundary:'.length),
							namespace: 'style-boundary',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'style-boundary' }, ({ path: name }) => ({
							contents: entries[name],
							loader: 'js',
							resolveDir: path.resolve('packages/octane'),
						}));
						// The control restores the broad import edge without copying or
						// changing either helper implementation or any DOM semantics.
						if (broad)
							plugin.onResolve({ filter: /style-values\.js$/ }, (args) => {
								if (args.importer.endsWith('/dom-binding-styles.ts'))
									return { path: path.resolve('packages/octane/src/dom-tables.js') };
							});
					},
				},
			],
		});
		const earlyFiles = new Set();
		const earlyInputs = new Set();
		const visit = (id) => {
			if (earlyFiles.has(id)) return;
			earlyFiles.add(id);
			const output = result.metafile.outputs[id];
			assert.ok(output, 'An emitted style dependency must resolve.');
			for (const [input, metadata] of Object.entries(output.inputs))
				if (metadata.bytesInOutput > 0) earlyInputs.add(input);
			for (const dependency of output.imports) {
				assert.equal(dependency.external, undefined);
				visit(dependency.path);
			}
		};
		for (const [id, output] of Object.entries(result.metafile.outputs))
			if (output.entryPoint === 'style-boundary:early') visit(id);
		assert.ok(earlyFiles.size > 0);
		let earlyGzip = 0;
		let combinedGzip = 0;
		for (const id of Object.keys(result.metafile.outputs)) {
			const bytes = gzipSync(await readFile(path.resolve(id)), { level: 9 }).length;
			combinedGzip += bytes;
			if (earlyFiles.has(id)) earlyGzip += bytes;
		}
		return { outdir, earlyInputs, earlyGzip, combinedGzip };
	};
	const baseline = await bundle(true);
	const selected = await bundle(false);
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	for (const result of [baseline, selected]) {
		const early = await import(pathToFileURL(path.join(result.outdir, 'early.mjs')).href);
		const renderer = await import(pathToFileURL(path.join(result.outdir, 'renderer.mjs')).href);
		const bound = window.document.createElement('div');
		const child = bound.appendChild(window.document.createElement('span'));
		const rendered = window.document.createElement('section');
		const root = renderer.createRoot(rendered);
		const binding = early.__createBindingStyles().connect(bound, () => {});
		try {
			for (const value of [
				{ width: 12, height: 0, opacity: 0.4, lineHeight: 1.5, '--tone': 13 },
				{ width: 0, marginLeft: -2, opacity: null, lineHeight: 2, '--tone': ' blue ' },
				null,
			]) {
				binding.write(binding.read(value));
				renderer.flushSync(() => root.render(renderer.createElement('div', { style: value })));
				assert.equal(bound.style.cssText, rendered.firstElementChild.style.cssText);
				assert.equal(bound.firstChild, child);
				if (value?.width === 12) {
					assert.equal(bound.style.width, '12px');
					assert.equal(bound.style.lineHeight, '1.5');
					assert.equal(bound.style.getPropertyValue('--tone'), '13');
				}
			}
			assert.deepEqual(
				{ ...early.__normalizeBindingStyle({ WebkitBoxFlex: 2, msFlex: 3, '--Tone': 4 }) },
				{ WebkitBoxFlex: '2', msFlex: '3', '--Tone': '4' },
			);
		} finally {
			binding.dispose();
			root.unmount();
		}
	}
	assert.ok([...baseline.earlyInputs].some((id) => id.endsWith('/dom-tables.js')));
	assert.ok(
		![...selected.earlyInputs].some((id) =>
			/(?:\/dom-tables\.js|\/runtime(?:\.server)?\.ts|\/runtime\/[^/]+\.ts|\/signals\/(?:engine|graph|facade)\.ts)$/.test(
				id,
			),
		),
		'The early style closure retained unrelated renderer tables or implementations.',
	);
	t.diagnostic(
		JSON.stringify({
			baselineEarlyGzip: baseline.earlyGzip,
			selectedEarlyGzip: selected.earlyGzip,
			baselineCombinedGzip: baseline.combinedGzip,
			selectedCombinedGzip: selected.combinedGzip,
		}),
	);
	assert.ok(selected.earlyGzip / baseline.earlyGzip < 0.8);
	assert.ok(selected.combinedGzip / baseline.combinedGzip < 1.01);
});

test('production StyleX recipes are shared by renderer and extracted binding entries', async (t) => {
	const directory = path.resolve('packages/octane');
	const filename = path.join(directory, 'SharedRecipeView.tsrx');
	// A neutral design-system-sized recipe, not a copy of an application component.
	// Dynamic selection prevents either consumer from folding away the variant table.
	const variants = Array.from(
		{ length: 48 },
		(_, index) =>
			`variant${index}: { paddingTop: ${index + 1}, marginInline: ${index % 9},
 color: '#${(index * 193 + 0x123456).toString(16)}', borderRadius: ${index % 13} }`,
	);
	const dynamics = Array.from(
		{ length: 12 },
		(_, index) => `dynamic${index}: (value) => ({ width: value, opacity: ${1 - index / 24} })`,
	);
	const view = `import * as stylex from '@octanejs/stylex';
const styles = stylex.create({
 base: { padding: 8, borderWidth: 1, borderStyle: 'solid' },
 active: { paddingTop: 24, color: 'rebeccapurple' },
 reset: { width: null, paddingTop: null },
 ${[...variants, ...dynamics].join(',\n')}
});
export function SharedRecipeView(props) @{ 'use dom bindings';
 <button sx={[styles.base, styles[props.variant], props.active && styles.active,
  ${dynamics.map((_, index) => `props.dynamic === ${index} && styles.dynamic${index}(props.width)`).join(',\n')},
  props.reset && styles.reset]}
  disabled={props.disabled}>{props.label as string}</button>
}`;
	const entries = {
		normal: `import {createRoot, flushSync} from 'octane';
import {SharedRecipeView} from './SharedRecipeView.tsrx';
export function mount(parent, source) {
 const root = createRoot(parent);
 const render = () => flushSync(() => root.render(SharedRecipeView, source.getSnapshot()));
 render();
 const unsubscribe = source.subscribe(render);
 return {dispose() { unsubscribe(); root.unmount(); }};
}`,
		early: `import {mountBindings} from 'octane/behavior';
import {SharedRecipeView} from './SharedRecipeView.tsrx';
export function mount(parent, source) { return mountBindings({parent}, SharedRecipeView, source); }`,
	};
	const bundle = async (sharing, names) => {
		const shared = new Map();
		const transformed = new Map();
		const result = await build({
			entryPoints: Object.fromEntries(names.map((name) => [name, `recipe-entry:${name}`])),
			outdir: path.join(directory, 'recipe-benchmark-output'),
			bundle: true,
			splitting: names.length > 1,
			write: false,
			minify: true,
			metafile: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'compiled-shared-stylex-recipes',
					setup(plugin) {
						plugin.onResolve({ filter: /^recipe-entry:/ }, ({ path: id }) => ({
							path: id.slice('recipe-entry:'.length),
							namespace: 'recipe-entry',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'recipe-entry' }, ({ path: name }) => ({
							contents: compile(entries[name], path.join(directory, `${name}.tsrx`), {
								mode: 'client',
								dev: false,
								hmr: false,
							}).code,
							loader: 'js',
							resolveDir: directory,
						}));
						plugin.onResolve({ filter: /SharedRecipeView\.tsrx(?:\?.*)?$/ }, ({ path: id }) => ({
							path: path.join(directory, id),
							namespace: 'recipe-view',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'recipe-view' }, ({ path: id }) => {
							const compiled = compile(view, id, {
								mode: 'client',
								dev: false,
								hmr: false,
								knownAttributeSpreads,
							});
							const output = transformStylex(compiled.code, {
								filename,
								dev: false,
								bindingConstants: sharing ? compiled.bindingConstants : undefined,
								inputSourceMap: compiled.map,
								stylexOptions: {
									styleResolution: 'application-order',
									sxPropName: 'sx',
									enableInlinedConditionalMerge: true,
								},
							});
							transformed.set(id, output);
							for (const record of output.sharedConstants) {
								if (shared.has(record.id)) assert.equal(shared.get(record.id), record.code);
								shared.set(record.id, record.code);
							}
							return { contents: output.code, loader: 'js', resolveDir: directory };
						});
						plugin.onResolve({ filter: /^virtual:octane-stylex-bindings\// }, ({ path: id }) => ({
							path: id,
							namespace: 'shared-recipe',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'shared-recipe' }, ({ path: id }) => {
							assert.ok(shared.has(id), 'Every shared import must resolve to its compiled module.');
							return { contents: shared.get(id), loader: 'js', resolveDir: directory };
						});
						plugin.onResolve({ filter: /^@octanejs\/stylex$/ }, () => ({
							path: path.resolve('packages/stylex/src/index.ts'),
						}));
					},
				},
			],
		});
		const earlyInputs = new Set();
		const earlyFiles = new Set();
		const visit = (id) => {
			if (earlyFiles.has(id)) return;
			earlyFiles.add(id);
			const output = result.metafile.outputs[id];
			assert.ok(output, 'Every emitted early-entry import must resolve.');
			for (const [input, metadata] of Object.entries(output.inputs))
				if (metadata.bytesInOutput > 0) earlyInputs.add(input);
			for (const imported of output.imports) {
				assert.equal(imported.external, undefined);
				visit(imported.path);
			}
		};
		for (const [id, output] of Object.entries(result.metafile.outputs))
			if (output.entryPoint === 'recipe-entry:early') visit(id);
		if (names.includes('early'))
			assert.ok(
				![...earlyInputs].some((name) =>
					/packages\/octane\/src\/(?:runtime(?:\.server)?\.ts|runtime\/[^/]+\.ts|signals\/(?:engine|graph|facade)\.ts)$/.test(
						name,
					),
				),
				'The extracted StyleX entry or its shared chunks retained the renderer or signal graph.',
			);
		const gzip = (files) =>
			files.reduce((bytes, file) => bytes + gzipSync(file.contents, { level: 9 }).length, 0);
		return {
			...result,
			shared,
			transformed,
			// Each emitted chunk is a separate transfer; include ALL chunks, not just entries.
			gzip: gzip(result.outputFiles),
			earlyGzip: gzip(
				result.outputFiles.filter((file) =>
					earlyFiles.has(path.relative(process.cwd(), file.path)),
				),
			),
			css: generateStylexCSS([...transformed.values()].flatMap((output) => output.rules)),
		};
	};
	const baseline = await bundle(false, ['normal', 'early']);
	const selected = await bundle(true, ['normal', 'early']);
	assert.equal(selected.transformed.size, 2);
	const ids = [...selected.transformed.values()].map((output) =>
		output.sharedConstants.map((record) => record.id),
	);
	assert.ok(
		ids[0].length > 0,
		'The compiled recipe must be shared, not duplicated in both entries.',
	);
	assert.deepEqual(ids[0], ids[1], 'Both consumers must import the same compiled recipe.');
	for (const id of selected.shared.keys())
		assert.equal(
			Object.values(selected.metafile.outputs).filter(
				(output) => output.inputs[`shared-recipe:${id}`]?.bytesInOutput > 0,
			).length,
			1,
			'Each shared recipe must be emitted exactly once across the paired output graph.',
		);
	assert.ok(selected.css.length > 0);
	assert.equal(selected.css, baseline.css, 'Sharing must not change the extracted stylesheet.');
	t.diagnostic(
		JSON.stringify({
			fixtureGitBlob: gitBlobHash(Buffer.from(view)),
			combinedGzip: selected.gzip,
			unsharedCombinedGzip: baseline.gzip,
			earlyClosureGzip: selected.earlyGzip,
			unsharedEarlyClosureGzip: baseline.earlyGzip,
		}),
	);
	assert.ok(
		selected.gzip / baseline.gzip < 0.99,
		`Shared/unshared combined gzip ratio: ${selected.gzip}/${baseline.gzip}`,
	);
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	const lanes = [];
	for (const sharing of [false, true])
		for (const name of ['normal', 'early']) {
			const result = await bundle(sharing, [name]);
			if (name === 'early') t.diagnostic(JSON.stringify({ sharing, earlyOnlyGzip: result.gzip }));
			const api = await import(
				'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64')
			);
			let snapshot = {
				variant: 'variant0',
				dynamic: 0,
				width: 12,
				active: false,
				reset: false,
				disabled: false,
				label: 'First',
			};
			const subscriptions = new Set();
			const host = window.document.createElement('div');
			window.document.body.append(host);
			const handle = api.mount(host, {
				getSnapshot: () => snapshot,
				subscribe(notify) {
					subscriptions.add(notify);
					return () => subscriptions.delete(notify);
				},
			});
			const button = host.querySelector('button');
			assert.ok(button);
			t.after(() => {
				handle.dispose();
				host.remove();
				assert.equal(subscriptions.size, 0);
			});
			lanes.push({
				button,
				update(props) {
					snapshot = { ...snapshot, ...props };
					for (const notify of subscriptions) notify();
					assert.equal(host.querySelector('button'), button);
					assert.equal(button.textContent, snapshot.label);
					assert.equal(button.disabled, snapshot.disabled);
					return [button.className, button.getAttribute('style')];
				},
			});
		}
	for (const props of [
		{},
		{ variant: 'variant47', dynamic: 11, width: 36, active: true, label: 'Changed' },
		{ width: null, disabled: true },
		{ width: '50%', reset: true },
		{ variant: 'variant12', width: 0, reset: false, active: false, disabled: false },
	]) {
		const results = lanes.map((lane) => lane.update(props));
		for (const result of results.slice(1)) assert.deepEqual(result, results[0]);
	}
});

test('extracted primitive values omit signal binding work without trusting casts or opaque results', (t) => {
	const cases = [
		{ expression: 'String(props.value)', primitive: true },
		{ expression: 'Number(props.value)', primitive: true },
		{ expression: 'BigInt(props.value)', primitive: true },
		{ expression: 'Date()', primitive: true },
		{ expression: '`value:${props.value}`', primitive: true },
		{ expression: 'typeof props.value', primitive: true },
		{ expression: 'props.value + 1', primitive: true },
		{ expression: '!props.value', primitive: true },
		{ expression: 'props.value++', primitive: true },
		{ expression: 'props.active ? String(props.value) : "fallback"', primitive: true },
		{ expression: 'String(props.left) || String(props.right)', primitive: true },
		{ expression: '(props.touch(), typeof props.value)', primitive: true },
		{ expression: 'props.value = String(props.other)', primitive: true },
		{ expression: 'props.value += props.other', primitive: true },
		{ expression: 'props.value as string', primitive: false },
		{ expression: 'props.value!', primitive: false },
		{ expression: 'props.value', primitive: false },
		{ expression: 'props.read()', primitive: false },
		{ expression: 'props.api.get()', primitive: false },
		{ expression: 'props.active ? String(props.value) : props.other', primitive: false },
		{ expression: 'String(props.left) || props.right', primitive: false },
		{ expression: 'props.value ||= props.other', primitive: false },
		{
			prefix: 'function String(value) { return value; }',
			expression: 'String(props.value)',
			primitive: false,
		},
		{
			prefix: 'globalThis.String = (value) => value;',
			expression: 'String(props.value)',
			primitive: false,
		},
		{
			prefix: "import { passThrough } from './value-barrel';",
			expression: 'passThrough(props.value)',
			primitive: false,
		},
	];
	let checked = 0;
	for (const extension of ['tsx', 'tsrx'])
		for (const dev of [false, true])
			for (const { expression, prefix = '', primitive } of cases) {
				const source = `${prefix}
export function App(props) {
					return <span title={${expression}}>{${expression} as string}</span>;
				}`;
				// Opaque results can carry handles only where opaque handles are admitted.
				const { code } = compile(source, `/project/primitive-binding.${extension}`, {
					mode: 'client',
					dev,
					hmr: false,
					opaqueSignalHandles: true,
				});
				// This is a compiler-cost guard: behavior is covered by public hydration
				// and late writable-prop tests. Count the emitted runtime capabilities,
				// rather than treating smaller fixture bytes as a speed measurement.
				const bindings = [...code.matchAll(/\bbindSignal\w*\s+as\b/g)];
				const description = `${extension}, ${dev ? 'dev' : 'prod'}: ${prefix} ${expression}`;
				if (primitive) assert.equal(bindings.length, 0, description);
				else assert.ok(bindings.length > 0, description);
				checked++;
			}
	t.diagnostic(`${checked} fixed-source primitive and opaque compiler controls`);
});

test('text and attribute bindings omit unselected control writer policies', async (t) => {
	const source = path.resolve('packages/octane/src');
	const alias = {
		'octane/internal/client': path.join(source, 'internal/client.ts'),
		'octane/signals': path.join(source, 'signals/index.ts'),
		octane: path.join(source, 'index.ts'),
	};
	const bundle = async (contents) => {
		const result = await build({
			stdin: { contents, resolveDir: path.dirname(source) },
			bundle: true,
			write: false,
			minify: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			alias,
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
		});
		return result.outputFiles[0].text;
	};
	// Compare actual compiled consumers in one pipeline. Both retain the same
	// model scope and updates; only the selected host channels differ.

	const app = `import {createRoot,flushSync} from 'octane';
import {createScope} from 'octane/signals';
function View(props) @{
 <section title={props.label}><p>{props.label as string}</p><input value={props.label} /><input type="checkbox" checked={props.checked} /><select value={props.selected}><option value="a">A</option><option value="b">B</option></select><textarea value={props.label} /></section>
}
export function mount(parent) {
 const scope=createScope({scopeKey:'writer-control'});
 const label$=scope.signal$('label','initial'), checked$=scope.signal$('checked',false), selected$=scope.signal$('selected','a');
 const root=createRoot(parent);root.render(View,{label:label$,checked:checked$,selected:selected$});
 return {update(){flushSync(()=>scope.batch(()=>{scope.set(label$,'updated');scope.set(checked$,true);scope.set(selected$,'b');}));},dispose(){root.unmount();scope.dispose();}};
}`;
	const buildConsumer = async (authored) =>
		bundle(
			compile(authored, path.join(source, 'writer-control.tsrx'), {
				mode: 'client',
				dev: false,
				hmr: false,
			}).code,
		);
	const plain = app.replace(
		'<input value={props.label} /><input type="checkbox" checked={props.checked} /><select value={props.selected}><option value="a">A</option><option value="b">B</option></select><textarea value={props.label} />',
		'',
	);
	assert.notEqual(plain, app);
	const plainCode = await buildConsumer(plain);
	const code = await buildConsumer(app);
	const plainBytes = gzipSync(plainCode, { level: 9 }).length;
	const controlsBytes = gzipSync(code, { level: 9 }).length;
	t.diagnostic(`compiled plain/control closure gzip: ${plainBytes}/${controlsBytes}`);
	assert.ok(plainBytes + 1000 <= controlsBytes, 'Unselected controls must be removable.');
	const window = new Window();
	const globals = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		window.close();
	});
	const plainApi = await import(
		'data:text/javascript;base64,' + Buffer.from(plainCode).toString('base64')
	);
	const plainHost = window.document.createElement('div');
	window.document.body.append(plainHost);
	const plainMounted = plainApi.mount(plainHost);
	try {
		const paragraph = plainHost.querySelector('p');
		const text = paragraph.firstChild;
		assert.equal(paragraph.textContent, 'initial');
		plainMounted.update();
		assert.equal(plainHost.querySelector('p'), paragraph);
		assert.equal(paragraph.firstChild, text);
		assert.equal(paragraph.textContent, 'updated');
		assert.equal(plainHost.querySelector('section').title, 'updated');
	} finally {
		plainMounted.dispose();
		plainHost.remove();
	}
	assert.equal(plainHost.childNodes.length, 0);
	const api = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
	const host = window.document.createElement('div');
	window.document.body.append(host);
	const mounted = api.mount(host);
	try {
		const paragraph = host.querySelector('p');
		const textNode = paragraph.firstChild;
		assert.equal(paragraph.textContent, 'initial');
		mounted.update();
		assert.equal(host.querySelector('p'), paragraph);
		assert.equal(paragraph.firstChild, textNode);
		assert.equal(paragraph.textContent, 'updated');
		assert.equal(host.querySelector('section').title, 'updated');
		assert.equal(host.querySelector('input').value, 'updated');
		assert.equal(host.querySelector('[type="checkbox"]').checked, true);
		assert.equal(host.querySelector('select').value, 'b');
		assert.equal(host.querySelector('textarea').value, 'updated');
	} finally {
		mounted.dispose();
		host.remove();
	}
	assert.equal(host.childNodes.length, 0);
});

test('local void root specialization needs every lexical use and the loaded export contract', async (t) => {
	const directory = path.resolve('packages/octane');
	const id = path.join(directory, 'LocalRoot.ts');
	const compiler = createOctaneCompiler({ root: directory, dev: false, hmr: false });
	const component = compiler.transform(
		'export default function View() @{ <main>Octane</main> }',
		path.join(directory, 'LocalView.tsrx'),
		{ collectVoidComponentExports: true },
	);
	assert.ok(component);
	assert.deepEqual(component.voidComponentExports, ['default']);
	const imports =
		"import {createRoot} from 'octane'; import View from './LocalView.tsrx'; import Other from './Other.tsrx';\n";
	const proves = (request, imported) =>
		request === './LocalView.tsrx' && component.voidComponentExports.includes(imported);
	const sources = [
		[
			'local',
			'export function run(el) { const root=createRoot(el); root.render(View); root.unmount(); }',
			true,
		],
		[
			'repeated void render',
			'export function run(el) { const root=createRoot(el); root.render(View); root.render(View, {}); root.unmount(); }',
			true,
		],
		[
			'unrelated root shadow',
			'export function run(el) { const root=createRoot(el); root.render(View); root.unmount(); } function unrelated(root) { root.render(Other); }',
			true,
		],
		[
			'function expression',
			'export const run=function(el) { const root=createRoot(el); root.render(View); root.unmount(); };',
			true,
		],
		[
			'block arrow',
			'export const run=el=>{ const root=createRoot(el); root.render(View); root.unmount(); };',
			true,
		],
		[
			'concise arrow with private function',
			'export const run=el=>(()=>{ const root=createRoot(el); root.render(View); root.unmount(); })();',
			true,
		],
		[
			'namespace exported root',
			'namespace N { export const root=createRoot(document.body); root.render(View); } export function run() { N.root.render("ordinary"); }',
			false,
		],
		[
			'merged namespace exported root',
			'namespace N { export const root=createRoot(document.body); root.render(View); } namespace N { export function replace() { N.root.render("ordinary"); } }',
			false,
		],
		[
			'namespace private function',
			'namespace N { export function run(el) { const root=createRoot(el); root.render(View); root.unmount(); } }',
			true,
		],
		[
			'module static block',
			'class N { static { const root=createRoot(document.body); root.render(View); root.unmount(); } }',
			false,
		],
		[
			'function static block',
			'export function run(el) { class N { static { const root=createRoot(el); root.render(View); root.unmount(); } } }',
			false,
		],
		['exported root', 'export const root=createRoot(document.body); root.render(View);', false],
		[
			'returned root',
			'export function run(el) { const root=createRoot(el); root.render(View); return root; }',
			false,
		],
		[
			'alias',
			'export function run(el) { const root=createRoot(el); root.render(View); const alias=root; }',
			false,
		],
		[
			'object escape',
			'export function run(el) { const root=createRoot(el); root.render(View); return {root}; }',
			false,
		],
		[
			'retained render and unmount callbacks',
			'export function run(el) { const root=createRoot(el); root.render(View); return {replace() { root.render(View); }, dispose: () => root.unmount()}; }',
			true,
		],
		[
			'callback escape',
			'export function run(el) { const root=createRoot(el); root.render(View); return () => root; }',
			false,
		],
		[
			'callback unknown render target',
			'export function run(el) { const root=createRoot(el); root.render(View); return () => root.render(Other); }',
			false,
		],
		[
			'callback component shadow',
			'export function run(el) { const root=createRoot(el); root.render(View); return (View) => root.render(View); }',
			false,
		],
		[
			'argument escape',
			'export function run(el) { const root=createRoot(el); root.render(View); consume(root); }',
			false,
		],
		[
			'method extraction',
			'export function run(el) { const root=createRoot(el); root.render(View); return root.render; }',
			false,
		],
		[
			'computed render',
			'export function run(el) { const root=createRoot(el); root["render"](View); }',
			false,
		],
		[
			'optional render',
			'export function run(el) { const root=createRoot(el); root.render?.(View); }',
			false,
		],
		[
			'unknown render target',
			'export function run(el) { const root=createRoot(el); root.render(View); root.render(Other); }',
			false,
		],
		[
			'dynamic render target',
			'export function run(el, Component) { const root=createRoot(el); root.render(View); root.render(Component); }',
			false,
		],
		[
			'renderable text',
			'export function run(el) { const root=createRoot(el); root.render(View); root.render("text"); }',
			false,
		],
		[
			'factory shadow',
			'export function run(el, createRoot) { const root=createRoot(el); root.render(View); }',
			false,
		],
		[
			'component shadow',
			'export function run(el, View) { const root=createRoot(el); root.render(View); }',
			false,
		],
		[
			'hoisted factory shadow',
			'export function run(el) { const root=createRoot(el); root.render(View); var createRoot; }',
			false,
		],
		[
			'TDZ component shadow',
			'export function run(el) { const root=createRoot(el); root.render(View); let View; }',
			false,
		],
		[
			'block escape',
			'export function run(el) { const root=createRoot(el); root.render(View); { consume(root); } }',
			false,
		],
		[
			'catch escape',
			'export function run(el) { const root=createRoot(el); root.render(View); try {} catch (error) { consume(root); } }',
			false,
		],
		[
			'class field escape',
			'export function run(el) { const root=createRoot(el); root.render(View); return class { field = root; }; }',
			false,
		],
		[
			'direct eval',
			'export function run(el) { const root=createRoot(el); root.render(View); eval("root.render(\\\"text\\\")"); }',
			false,
		],
		[
			'typed direct eval',
			'export function run(el) { const root=createRoot(el); root.render(View); (eval as Function)("root.render(\\\"text\\\")"); }',
			false,
		],
	];
	let checked = 0;
	for (const extension of ['ts', 'js'])
		for (const [label, body, eligible] of sources) {
			if (extension === 'js' && label.includes('namespace')) continue;
			const source = imports + body;
			const output = slotHooks(source, id.replace(/ts$/, extension), {
				dev: false,
				hmr: false,
				isVoidComponentImport: proves,
			});
			assert.equal(
				output?.code.includes('__createVoidRoot') === true,
				eligible,
				`${extension}: ${label}`,
			);
			if (eligible)
				assert.deepEqual(findVoidRootImports(source, id), [
					{ request: './LocalView.tsrx', imported: 'default' },
				]);
			for (const options of [
				{ hmr: 'vite' },
				{ hmr: 'webpack' },
				{ profile: true },
				{ dev: true },
			]) {
				const transformed = compiler.transform(source, id, {
					isVoidComponentImport: proves,
					...options,
				});
				assert.equal(
					transformed?.code.includes('__createVoidRoot') === true,
					false,
					`${label}: ${JSON.stringify(options)}`,
				);
			}
			checked++;
		}

	// JSX entries use the full compiler, which shares the same lifetime proof.
	for (const [label, body, eligible] of sources) {
		const transformed = compiler.transform(imports + body, id.replace(/ts$/, 'tsx'), {
			isVoidComponentImport: proves,
		});
		assert.equal(
			transformed?.code.includes('__createVoidRoot') === true,
			eligible,
			`full JSX compiler: ${label}`,
		);
		checked++;
	}

	const entry =
		imports +
		`export function run(host) { const root=createRoot(host); root.render(View); const text=host.textContent; root.unmount(); return {text,cleaned:host.childNodes.length===0}; }`;
	const window = new Window();
	const previous = new Map();
	for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'Comment', 'Text']) {
		previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === 'window' ? window : window[name],
		});
	}
	t.after(() => {
		for (const [name, descriptor] of previous)
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		window.close();
	});
	const bytes = [];
	for (const specialize of [false, true]) {
		const transformed = compiler.transform(entry, id, {
			isVoidComponentImport: specialize ? proves : () => false,
		});
		const bundled = await build({
			stdin: { contents: transformed.code, resolveDir: directory },
			bundle: true,
			write: false,
			minify: true,
			format: 'esm',
			platform: 'browser',
			target: 'esnext',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			plugins: [
				{
					name: 'loaded-compiled-contract',
					setup(plugin) {
						plugin.onResolve({ filter: /^\.\/(?:LocalView|Other)\.tsrx$/ }, () => ({
							path: 'view',
							namespace: 'local-void-view',
						}));
						plugin.onLoad({ filter: /.*/, namespace: 'local-void-view' }, () => ({
							contents: component.code,
							loader: 'js',
							resolveDir: directory,
						}));
					},
				},
			],
		});
		const code = bundled.outputFiles[0].text;
		const api = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
		const host = window.document.createElement('div');
		window.document.body.append(host);
		assert.deepEqual(api.run(host), { text: 'Octane', cleaned: true });
		host.remove();
		bytes.push(gzipSync(code, { level: 9 }).length);
	}
	assert.ok(
		bytes[1] <= bytes[0] * 0.6,
		`Loaded local void root must delete the generic return graph: ${bytes.join(' -> ')} gzip`,
	);
	t.diagnostic(
		`${checked} lexical/escape controls; actual compiled contract generic ${bytes[0]} -> local ${bytes[1]} gzip with matching text and cleanup`,
	);
});

test('same-file void roots remove returned-value machinery while preserving stock consumers', async (t) => {
	for (const id of ['root-static-local', 'hooks-state', 'hydrate-root']) {
		const filename = path.resolve(`benchmarks/bundle-size/fixtures/minimal/${id}.tsrx`);
		const authored = await readFile(filename, 'utf8');
		const sizes = [];
		for (const opaque of [false, true]) {
			// The sequence expression intentionally declines exact-factory proof.
			// Both programs execute the same public createRoot/render/unmount ABI.
			const source = opaque
				? id === 'hydrate-root'
					? authored.replace('hydrateRoot(container,', '(0, hydrateRoot)(container,')
					: authored.replace('createRoot(container)', '(0, createRoot)(container)')
				: authored;
			assert.notEqual(source, opaque ? authored : '', `${id}: matched generic control`);
			const compiled = compile(source, filename, { mode: 'client', dev: false, hmr: false }).code;
			const result = await build({
				stdin: { contents: compiled, resolveDir: path.resolve('packages/octane'), loader: 'js' },
				bundle: true,
				write: false,
				minify: true,
				format: 'iife',
				globalName: '__OCTANE_REACHABILITY__',
				platform: 'browser',
				target: 'esnext',
				legalComments: 'none',
				tsconfigRaw: { compilerOptions: {} },
				define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
			});
			const code = result.outputFiles[0].text;
			await verifyScenario(id, code);
			sizes.push(gzipSync(code, { level: 9 }).length);
		}
		assert.ok(
			sizes[0] < sizes[1] * (id === 'hydrate-root' ? 0.75 : 0.6),
			`${id}: proven root ${sizes[0]} gzip; generic control ${sizes[1]} gzip`,
		);
		t.diagnostic(
			`${id}: proven ${sizes[0]}, generic ${sizes[1]} gzip bytes; both stock semantic controls pass`,
		);
	}
});

test('same-file root optimization proves complete lifetimes across bindings and modes', (t) => {
	const { parseModule } = createRequire(
		new URL('../../packages/octane/package.json', import.meta.url),
	)('@tsrx/core');
	const previous = process.env.OCTANE_COMPILE_FROZEN_AST;
	process.env.OCTANE_COMPILE_FROZEN_AST = '1';
	let checked = 0;
	const check = (source, helper, selected, options = {}) => {
		const code = compile(source, 'root-proof.tsrx', { hmr: false, dev: false, ...options }).code;
		const imports = new Set(
			parseModule(code, 'root-proof.js').body.flatMap((node) =>
				node.type === 'ImportDeclaration'
					? node.specifiers.map((specifier) => specifier.imported?.name)
					: [],
			),
		);
		const specialized =
			imports.has(helper) ||
			(helper === '__createVoidRoot' &&
				(imports.has('__createVoidRootDefaultOptions') ||
					imports.has('__createVoidRootPlainOptions'))) ||
			(helper === '__hydrateVoidRoot' &&
				(imports.has('__hydrateVoidRootDefaultOptions') ||
					imports.has('__hydrateVoidRootPlainOptions')));
		assert.equal(specialized, selected, source + JSON.stringify(options));
		checked++;
	};
	const createPrefix =
		"import {createRoot} from 'octane';\nfunction View() @{ <main>first</main> }\n";
	const createBody =
		'export function mount(el) { const root=createRoot(el); root.render(View); root.unmount(); }';
	const hydratePrefix =
		"import {hydrateRoot} from 'octane';\nfunction View() @{ <main>first</main> }\n";
	const hydrateBody =
		'export function mount(el) { const root=hydrateRoot(el,View); root.unmount(); }';
	try {
		check(createPrefix + createBody, '__createVoidRoot', true);
		check(hydratePrefix + hydrateBody, '__hydrateVoidRoot', true);
		// A non-exported module root has the same closed lifetime as a local one.
		check(
			createPrefix + 'const root=createRoot(el); root.render(View); root.unmount();',
			'__createVoidRoot',
			true,
		);
		check(
			hydratePrefix +
				'export function mount(el){const root=hydrateRoot(el,<View/>);root.render(View);root.unmount();}',
			'__hydrateVoidRoot',
			true,
		);
		// Direct calls in closures that outlive the creator keep a closed set of
		// render targets.
		check(
			createPrefix +
				'export function mount(el) { const root=createRoot(el); root.render(View); return () => root.unmount(); }',
			'__createVoidRoot',
			true,
		);
		check(
			hydratePrefix +
				'export function mount(el){const root=hydrateRoot(el,View);return {replace(){root.render(View);},dispose:()=>root.unmount()};}',
			'__hydrateVoidRoot',
			true,
		);
		for (const body of [
			'namespace N { export const root=createRoot(el); root.render(View); root.unmount(); }',
			'class C { static { const root=createRoot(el); root.render(View); root.unmount(); } }',
			'export function mount(el) { const root=createRoot(el); root.render(View); return root; }',
			'export function mount(el, unknown) { const root=createRoot(el); root.render(View); root.render(unknown); }',
			'export function mount(el) { const root=createRoot(el); root.render(View); return () => root; }',
			'export function mount(el, unknown) { const root=createRoot(el); root.render(View); return () => root.render(unknown); }',
			'export function mount(el) { const root=createRoot(el); root.render(View); return (View) => root.render(View); }',
			'export function mount(el) { const root=createRoot(el); root["render"](View); root.unmount(); }',
			'export function mount(el) { const root=createRoot(el); root.render(View); eval("root.render(1)"); }',
			'function Outer() { function mount(el) { const root=createRoot(el); root.render(View); root.unmount(); } return <section/>; }',
			'namespace N { function mount(el) {const root=createRoot(el);root.render(View);root.unmount();} }',
		])
			check(createPrefix + body, '__createVoidRoot', false);
		for (const definition of [
			'const View=()=> @{ <main>first</main> };',
			'let View=()=> @{ <main>first</main> };',
			'function View() { return <main>first</main>; }',
			'function View() @{ return "ordinary"; <main>first</main> }',
			'function View(props) @{ if(!props.ready) return null; <main>first</main> }',
		])
			check(
				"import {createRoot} from 'octane';\n" + definition + '\n' + createBody,
				'__createVoidRoot',
				false,
			);
		for (const args of [
			'el,<View key="k"/>,{},{}',
			'el,<view/>',
			'el,<View.Part/>',
			'el,"returned"',
			'el,null',
			'el',
			'el,unknown',
			'el,(0,View)',
			'el,views.View',
			'el,View,...props',
		]) {
			check(
				hydratePrefix +
					`export function mount(el,unknown,props,views){const root=hydrateRoot(${args});root.render(View);root.unmount();}`,
				'__hydrateVoidRoot',
				false,
			);
		}
		for (const body of [
			'const root=hydrateRoot(el,View);root.render(unknown);root.unmount();',
			'const root=hydrateRoot(el,View);return root;',
			'const root=hydrateRoot(el,View);return()=>root;',
			'const root=hydrateRoot(el,View);return()=>root.render(unknown);',
			'const root=hydrateRoot(el,View);root["render"](View);',
			'const root=hydrateRoot(el,View);root.render?.(View);',
			'const root=hydrateRoot(el,View);const alias=root;alias.render(View);',
			'const root=hydrateRoot(el,View);const other=hydrateRoot(el,unknown,eval("View=()=>1"));root.unmount();',
		])
			check(
				hydratePrefix + `export function mount(el,unknown){${body}}`,
				'__hydrateVoidRoot',
				false,
			);
		for (const body of [
			'export function mount(el,View){const root=hydrateRoot(el,View);root.unmount();}',
			'export function mount(el,hydrateRoot){const root=hydrateRoot(el,View);root.unmount();}',
			'function replace(){View=()=>1;}export function mount(el){const root=hydrateRoot(el,View);root.unmount();}',
			'namespace N {export const root=hydrateRoot(el,View);root.unmount();}',
			'class C {static{const root=hydrateRoot(el,View);root.unmount();}}',
		])
			check(hydratePrefix + body, '__hydrateVoidRoot', false);
		for (const options of [
			{ dev: true },
			{ hmr: 'vite' },
			{ hmr: 'webpack' },
			{ profile: true },
			{ mode: 'server' },
			{ renderer: { id: 'dom', module: 'octane', target: 'dom' } },
		]) {
			check(createPrefix + createBody, '__createVoidRoot', false, options);
			check(hydratePrefix + hydrateBody, '__hydrateVoidRoot', false, options);
		}
		// Renderer boundaries gate per module: project-wide boundary options keep a
		// module that renders no boundary tag specialized, while a module that does
		// render one keeps the public factories.
		check(createPrefix + createBody, '__createVoidRoot', true, SCENE_BOUNDARY_OPTIONS);
		check(hydratePrefix + hydrateBody, '__hydrateVoidRoot', true, SCENE_BOUNDARY_OPTIONS);
		for (const [prefix, body, helper] of [
			[createPrefix, createBody, '__createVoidRoot'],
			[hydratePrefix, hydrateBody, '__hydrateVoidRoot'],
		])
			check(
				withSceneBoundary(prefix, '<main>first</main>') + body,
				helper,
				false,
				SCENE_BOUNDARY_OPTIONS,
			);
		check(
			createPrefix + 'function unrelated(View){View=()=>1;}\n' + createBody,
			'__createVoidRoot',
			true,
		);
	} finally {
		if (previous === undefined) delete process.env.OCTANE_COMPILE_FROZEN_AST;
		else process.env.OCTANE_COMPILE_FROZEN_AST = previous;
	}
	t.diagnostic(
		`${checked} fixed-source activation controls; public semantics covered by same-file root tests and matched stock bundle controls`,
	);
});

test('root optimization fails closed on unscoped runtime AST references', async (t) => {
	const { parseModule, builders: b } = createRequire(
		new URL('../../packages/octane/package.json', import.meta.url),
	)('@tsrx/core');
	const { findRootFactoryImports, proveVoidRoots } =
		await import('../../packages/octane/src/compiler/void-roots.js');
	const findLocalVoidRootCallees = (ast, definitions, components) =>
		proveVoidRoots(ast, {
			factories: findRootFactoryImports(ast),
			component: (name) => ([...definitions].some((id) => id.name === name) ? true : undefined),
			skip: (node) => components.has(node),
		});
	for (const factory of ['createRoot(el)', 'hydrateRoot(el,View)']) {
		const ast = parseModule(
			`import {createRoot,hydrateRoot} from 'octane';function View() @{<main>server</main>}function mount(el){const root=${factory};root.render(View);function decorated(){}root.unmount();}`,
			'unscoped-root.tsrx',
		);
		const view = ast.body[1],
			mount = ast.body[2];
		// Synthesized AST proof control, not supported authored function-decorator
		// syntax: runtime traversal visits this reference, lexical analysis does not.
		const decorated = {
			...mount,
			body: {
				...mount.body,
				body: mount.body.body.map((node) =>
					node.type === 'FunctionDeclaration'
						? {
								...node,
								decorators: [
									{ type: 'Decorator', expression: b.call(b.id('publish'), [b.id('root')]) },
								],
							}
						: node,
				),
			},
		};
		const supplied = { ...ast, body: [ast.body[0], view, decorated] };
		const freeze = (node) => {
			if (node && typeof node === 'object' && !Object.isFrozen(node)) {
				Object.freeze(node);
				for (const child of Object.values(node)) freeze(child);
			}
		};
		freeze(supplied);
		freeze(ast);
		assert.equal(
			findLocalVoidRootCallees(ast, new Set([view.id]), new Set([view])).length,
			1,
			factory + ' positive control',
		);
		assert.equal(
			findLocalVoidRootCallees(supplied, new Set([view.id]), new Set([view])).length,
			0,
			factory + ' unscoped reference',
		);
	}
	t.diagnostic(
		'2 frozen COW AST positive/negative pairs; future-proof admission, not a reproduced supported runtime bug',
	);
});

test('repeated opaque primitive attributes omit policy probes without hiding handles or controls', async (t) => {
	for (const dev of [false, true]) {
		for (const extension of ['tsrx', 'tsx']) {
			for (const attributeCount of [1, 100]) {
				const result = await measureOpaqueAttributes({ dev, extension, attributeCount });
				const { snapshot, ...metrics } = result;
				t.diagnostic(JSON.stringify(metrics));
				assert.deepEqual(
					result.steady,
					{ helperEntries: 0, policyEntries: 0 },
					'A value equal to the committed one records nothing for the commit.',
				);
				for (const [phase, count] of [
					['changed', 1],
					['nan', 2],
					['undefinedCalls', 1],
					['objects', 1],
					['functions', 1],
				]) {
					assert.deepEqual(
						result[phase],
						{ helperEntries: count * attributeCount, policyEntries: count * attributeCount },
						`${phase}: the binding path remains available.`,
					);
				}
				assert.equal(result.handles.helperEntries, attributeCount);
				// The first real handle can re-enter once to establish stamped ownership.
				assert.ok(result.handles.policyEntries >= attributeCount);
			}
		}
	}
});

test('private compiled contexts omit descriptor rendering with a callable exported control', async (t) => {
	const filename = path.resolve('benchmarks/bundle-size/fixtures/minimal/context.tsrx');
	const authored = await readFile(filename, 'utf8');
	const sizes = [];
	for (const exported of [false, true]) {
		const source =
			authored +
			(exported
				? `
import {createElement} from 'octane';
export {ThemeContext};
export function descriptor(parent) {
 const root=createRoot(parent);
 root.render(ThemeContext,{value:'external',children:createElement('article',{children:'Descriptor children'})});
 const before=parent.textContent;
 root.render(ThemeContext,{value:'external',children:['ordinary',' children']});
 root.unmount();
 return {before,cleaned:parent.childNodes.length===0};
}
`
				: '');
		const compiled = compile(source, filename, { mode: 'client', dev: false, hmr: false }).code;
		const result = await build({
			stdin: { contents: compiled, resolveDir: path.resolve('packages/octane'), loader: 'js' },
			bundle: true,
			write: false,
			minify: true,
			format: 'iife',
			globalName: '__OCTANE_REACHABILITY__',
			platform: 'browser',
			target: 'esnext',
			legalComments: 'none',
			tsconfigRaw: { compilerOptions: {} },
			define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
		});
		const code = result.outputFiles[0].text;
		await verifyScenario('context', code);
		if (exported) {
			const window = new Window();
			try {
				window.eval(code);
				const host = window.document.createElement('div');
				window.document.body.appendChild(host);
				assert.deepEqual(
					JSON.parse(JSON.stringify(window.__OCTANE_REACHABILITY__.descriptor(host))),
					{ before: 'Descriptor children', cleaned: true },
				);
			} finally {
				await window.happyDOM.close();
			}
		}
		sizes.push(gzipSync(code, { level: 9 }).length);
	}
	assert.ok(sizes[0] < sizes[1] * 0.7, `Private ${sizes[0]} vs exported ${sizes[1]} gzip`);
	t.diagnostic(
		`Private ${sizes[0]} -> exported ${sizes[1]} gzip; provider updates and cleanup match`,
	);
});

test('private context proof declines escaped values and noncompiled child dialects', (t) => {
	const require = createRequire(path.resolve('packages/octane/package.json'));
	const { parseModule } = require('@tsrx/core');
	const prefix =
		"import {createContext,useContext,createElement,descriptorChildren} from 'octane';\nconst Theme=createContext('default');\n";
	const provider = 'function App() @{ <Theme value="provided"><span>child</span></Theme> }\n';
	const escapes = [
		'export {Theme};',
		'export default Theme;',
		'export function exposed() {return Theme;}',
		'const alias=Theme;',
		'const holder={Theme};',
		'const holder=[Theme];',
		'consume(Theme);',
		'const reflected=Theme.defaultValue;',
		'const {defaultValue}=Theme;',
		'descriptorChildren(Theme);',
		'createElement(Theme,{children:"descriptor"});',
		'function change(root) {root.render(Theme,{children:"descriptor"});}',
		'function read() {return useContext(consume(Theme));}',
		'function read(Theme) {return Theme;}',
		'function read() {eval("Theme({children:[]})");}',
		'class Escape {static value=Theme;}',
		'class Escape {static {consume(Theme);}}',
		'const closure=createContext(()=>Theme);',
		'function App2() @{ <Theme value={Theme}><span /></Theme> }',
		'function App2() @{ <Theme.Render /> }',
		'const node=<Theme value="descriptor"><span /></Theme>;',
		'function App2(props) @{ <Theme {...props} /> }',
		'function App2(props) @{ <Theme value="descriptor" children={props.children} /> }',
		'function App2(props) @{ <Theme __proto__={props.proto} /> }',
		'function App2(props) @{ <Theme ns:children={props.children} /> }',
		'function App2(props) @{ <Theme __compiler={props.children} /> }',
		...[
			'(value)=>value',
			'((value)=>value) as unknown',
			'((value)=>value)!',
			'((value)=>value) satisfies Function',
			'(((value)=>value))',
		].map((child) => `function App2() @{ <Theme value="descriptor">{${child}}</Theme> }`),
		// Element descriptors reach a provider under a descriptorChildren component
		// and from the returned-JSX form of a directly called template function.
		...[
			'<Theme value="descriptor"><span /></Theme>',
			'<p><Theme value="descriptor"><span /></Theme></p>',
			'<><Theme value="descriptor"><span /></Theme></>',
			'@{ <Theme value="descriptor"><span /></Theme> }',
			'<Ordinary><Theme value="descriptor"><span /></Theme></Ordinary>',
		].map(
			(child) =>
				`const Frame=descriptorChildren(Ordinary);\nfunction Ordinary(props) @{ <div>{props.children}</div> }\nfunction App2() @{ <Frame>${child}</Frame> }`,
		),
		'import {ReactCompat} from \'octane/react\';\nfunction App2() @{ <ReactCompat><Theme value="descriptor"><span /></Theme></ReactCompat> }',
		'function Helper() @{ <Theme value="descriptor"><span /></Theme> }\nconst value=Helper();',
		'const Helper=() => @{ <Theme value="descriptor"><span /></Theme> };\nconst value=Helper.call(null);',
		'function App2() @{ function inner() @{ <Theme value="descriptor"><span /></Theme> } <div>{inner()}</div> }',
		'const Wrapped=wrap(() => @{ <Theme value="descriptor"><span /></Theme> });',
		'function App2(props) @{ <div>{props.rows.map(() => @{ <Theme value="descriptor"><span /></Theme> })}</div> }',
	];
	// Template bodies that stay compiled: a setup block is its own render body,
	// a shadowed marker name is an ordinary component, and passing a component
	// to a call that renders it is not a direct call.
	const retained = [
		'const Frame=descriptorChildren(Ordinary);\nfunction Ordinary(props) @{ <div>{props.children}</div> }\nfunction App2(props) @{ <Frame>@{ const value=props.value; <Theme value={value}><span /></Theme> }</Frame> }',
		'const Frame=descriptorChildren(Ordinary);\nfunction Ordinary(props) @{ <div>{props.children}</div> }\nfunction App2(props) @{ const Frame=props.frame; <Frame><Theme value="shadowed"><span /></Theme></Frame> }',
		'import {memo} from \'octane\';\nconst Memo=memo(function Memo() @{ <Theme value="memo"><span /></Theme> });',
		'function mount(root) {root.render(App, {});}',
	];
	function freeze(value) {
		if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	for (const extra of ['', ...escapes]) {
		const ast = parseModule(prefix + provider + extra, 'private-context.tsrx');
		freeze(ast);
		assert.equal(findPrivateCompiledContexts(ast).has('Theme'), extra === '', extra);
	}
	for (const extra of retained) {
		const ast = parseModule(prefix + provider + extra, 'private-context.tsrx');
		freeze(ast);
		assert.equal(findPrivateCompiledContexts(ast).has('Theme'), true, extra);
	}
	// The bundler proves an imported component keeps descriptor children.
	const imported = parseModule(
		prefix +
			provider +
			'import {Frame} from \'./frame\';\nfunction App2() @{ <Frame><Theme value="descriptor"><span /></Theme></Frame> }',
		'private-context.tsrx',
	);
	freeze(imported);
	assert.equal(findPrivateCompiledContexts(imported).has('Theme'), true, 'unproven import');
	assert.equal(
		findPrivateCompiledContexts(
			imported,
			(request, name) => request === './frame' && name === 'Frame',
		).has('Theme'),
		false,
		'descriptorChildren import',
	);
	const ast = parseModule(prefix + provider + 'function decorate(){}', 'private-context.tsrx');
	const supplied = {
		...ast,
		body: ast.body.map((node) =>
			node.type === 'FunctionDeclaration' && node.id.name === 'decorate'
				? {
						...node,
						decorators: [{ type: 'Decorator', expression: { type: 'Identifier', name: 'Theme' } }],
					}
				: node,
		),
	};
	freeze(supplied);
	freeze(ast);
	assert.equal(findPrivateCompiledContexts(ast).has('Theme'), true, 'positive scoped control');
	assert.equal(
		findPrivateCompiledContexts(supplied).has('Theme'),
		false,
		'unscoped runtime reference',
	);
	t.diagnostic(
		`${escapes.length} authored lifetime/dialect and ${retained.length} retained controls on frozen parser ASTs`,
	);
});

test('private context specialization preserves factory source ranges and deployment boundaries', () => {
	const authored =
		"import {createContext as context,useContext} from 'octane';\nconst Theme=context('default');\nfunction Reader() @{<span>{useContext(Theme) as string}</span>}\nexport function App() @{<Theme value=\"provided\"><Reader/></Theme>}";
	const options = [
		{ specialize: true },
		{ dev: true },
		{ hmr: 'vite' },
		{ hmr: 'webpack' },
		{ profile: true },
		{ mode: 'server' },
		{ renderer: { id: 'dom', module: 'octane', target: 'dom' } },
		// Only a module that renders a renderer boundary tag loses the
		// specialization; project-wide boundary options alone do not.
		{ ...SCENE_BOUNDARY_OPTIONS, specialize: true },
		{
			...SCENE_BOUNDARY_OPTIONS,
			source: withSceneBoundary(authored, '<Theme value="provided"><Reader/></Theme>'),
		},
	];
	for (const { source = authored, specialize = false, ...settings } of options) {
		const result = compile(source, 'private-context.tsrx', {
			dev: false,
			hmr: false,
			mode: 'client',
			...settings,
			inspect: true,
		});
		const start = source.indexOf("context('default')");
		assert.ok(
			result.inspect.segments.some(
				(segment) => segment.srcStart === start && segment.srcEnd === start + 'context'.length,
			),
			'factory callee range ' + JSON.stringify(settings),
		);
		const specialized = result.inspect.ast.body.some(
			(node) =>
				node.type === 'ImportDeclaration' &&
				node.source.value === 'octane/internal/client' &&
				node.specifiers.some((specifier) => specifier.imported?.name === '__createCompiledContext'),
		);
		assert.equal(specialized, specialize, JSON.stringify(settings) + source);
	}
	for (const importSource of ['octane/server', 'octane/native', 'octane/lynx']) {
		const source = authored.replace("from 'octane'", "from '" + importSource + "'");
		assert.equal(
			findPrivateCompiledContexts(
				createRequire(path.resolve('packages/octane/package.json'))('@tsrx/core').parseModule(
					source,
					'private-context.tsrx',
				),
			).size,
			0,
			importSource,
		);
	}
});

test('the keyless core entry bundles the shared graph with local capabilities', async () => {
	const bundle = await build({
		stdin: {
			contents: "export * from 'octane/signals/core'",
			resolveDir: path.resolve('packages/octane'),
		},
		bundle: true,
		write: false,
		minify: true,
		format: 'esm',
		platform: 'browser',
		metafile: true,
		define: { 'process.env.NODE_ENV': '"production"' },
	});
	// The keyed node lives in the shared graph module. Its class should disappear
	// even when the consuming bundler leaves the profiling flag unresolved.
	assert.doesNotMatch(bundle.outputFiles[0].text, /hasNativeBrand\(/);
	const output = Object.values(bundle.metafile.outputs)[0];
	const inputs = Object.entries(output.inputs).map(([file, { bytesInOutput }]) => ({
		path: path.resolve(file),
		bytesInOutput,
	}));
	assert.ok(
		inputs.some(({ path, bytesInOutput }) => path.endsWith('/signals/graph.ts') && bytesInOutput),
	);
	verifyBundleInputs({ id: 'keyless-core', rendererFree: true }, inputs);
	for (const { path, bytesInOutput } of inputs) {
		if (bytesInOutput) {
			assert.doesNotMatch(
				path,
				/\/(signals\/(engine|pending|candidate-producers)|data-encoding)\.ts$/,
			);
		}
	}
});
