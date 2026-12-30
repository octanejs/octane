import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { build, type Plugin, type Rolldown } from 'vite';
import { octane } from 'octane/compiler/vite';
import { evaluateCompiledFixtureCode } from './_server-fixture.js';

// A production build proves imported void components by loading each child
// module during its importer's transform. Component cycles used to deadlock
// that proof (#1741), so every build races a deadline: a hang fails in seconds
// instead of stalling the suite.
const BUILD_DEADLINE = 10_000;
const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ENTRY = (component: string) => `import { createRoot, flushSync } from 'octane';
import ${component} from './${component}.tsrx';
export function run(host) {
	const root = createRoot(host);
	root.render(${component}, { depth: 3 });
	flushSync(() => {});
	const text = host.textContent;
	root.unmount();
	return { text, empty: host.childNodes.length === 0 };
}
`;

// Each component renders the next one while `depth` lasts; the last one
// renders the first again when the graph is cyclic.
function components(names: string[], cyclic: boolean) {
	const files: Record<string, string> = {};
	names.forEach((name, index) => {
		const next = cyclic || index < names.length - 1 ? names[(index + 1) % names.length] : null;
		files[`${name}.tsrx`] =
			(next === null ? '' : `import ${next} from './${next}.tsrx';\n`) +
			`export default function ${name}({ depth }) @{\n` +
			`\t<main><span>${name}</span>` +
			(next === null ? '' : `@if (depth > 0) { <${next} depth={depth - 1} /> }`) +
			`</main>\n}\n`;
	});
	return files;
}

function fixture(files: Record<string, string>) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-void-cycles-')));
	roots.push(root);
	mkdirSync(join(root, 'node_modules'));
	symlinkSync(PACKAGE_ROOT, join(root, 'node_modules/octane'), 'dir');
	writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
	for (const [file, source] of Object.entries(files)) writeFileSync(join(root, file), source);
	return root;
}

async function buildFixture(root: string, inputs: string[], plugins: Plugin[] = []) {
	const compiled: Record<string, string> = {};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Vite build did not finish within ${BUILD_DEADLINE}ms.`)),
			BUILD_DEADLINE,
		);
	});
	try {
		const result = await Promise.race([
			build({
				root,
				configFile: false,
				logLevel: 'silent',
				plugins: [
					octane({ hmr: false }),
					...plugins,
					{
						name: 'capture-compiled-modules',
						transform(code, id) {
							if (id.startsWith(root + '/')) compiled[id.slice(root.length + 1)] = code;
						},
					},
				],
				build: {
					write: false,
					minify: false,
					// Library mode keeps each entry's exports for the test to call.
					lib: {
						entry: Object.fromEntries(inputs.map((input) => [input, join(root, input)])),
						formats: ['es'],
					},
					rolldownOptions: { external: (id) => id === 'octane' || id.startsWith('octane/') },
				},
			}),
			deadline,
		]);
		const output = (Array.isArray(result) ? result : [result]).flatMap((item) => {
			if (!('output' in item)) throw new Error('Expected a one-shot Vite build.');
			return item.output;
		});
		const chunks = output.filter(
			(item): item is Rolldown.OutputChunk => item.type === 'chunk' && item.isEntry,
		);
		return { compiled, chunks };
	} finally {
		clearTimeout(timer);
	}
}

function run(chunk: Rolldown.OutputChunk) {
	const fixtureModule = evaluateCompiledFixtureCode(
		chunk.code,
		chunk.fileName,
		'client',
		undefined,
	);
	const host = document.createElement('div');
	document.body.append(host);
	try {
		return fixtureModule.run(host);
	} finally {
		host.remove();
	}
}

describe('production Vite void-component proofs across import cycles', { timeout: 30_000 }, () => {
	it('specializes an acyclic component chain', async () => {
		const root = fixture({ ...components(['A', 'B'], false), 'entry.ts': ENTRY('A') });
		const { compiled, chunks } = await buildFixture(root, ['entry.ts']);
		expect(compiled['entry.ts']).toContain('__createVoidRoot');
		// A hookless void export is also proven lite.
		expect(compiled['A.tsrx']).toContain('componentSlotLite(');
		expect(run(chunks[0])).toEqual({ text: 'AB', empty: true });
	});

	it('proves lite edges transitively through a hookless chain', async () => {
		const root = fixture({ ...components(['A', 'B', 'C'], false), 'entry.ts': ENTRY('A') });
		const { compiled, chunks } = await buildFixture(root, ['entry.ts']);
		// Each lite proof rests on the proof of the module below it.
		expect(compiled['A.tsrx']).toContain('componentSlotLite(');
		expect(compiled['B.tsrx']).toContain('componentSlotLite(');
		expect(run(chunks[0])).toEqual({ text: 'ABC', empty: true });
	});

	it('proves a Strong hookful export lite only for Strong importers', async () => {
		const importer = (name: string, strong: boolean) =>
			(strong ? '"use strong";\n' : '') +
			`import B from './B.tsrx';\n` +
			`export default function ${name}() @{ <main><span>${name}</span><B /></main> }\n`;
		const counter =
			'"use strong";\nimport { useState } from \'octane\';\n' +
			'export default function B() @{\n' +
			'\tconst [count, setCount] = useState(1);\n' +
			"\t<b onClick={() => setCount(count + 1)}>{('B' + count) as string}</b>\n}\n";
		for (const strong of [true, false]) {
			const root = fixture({
				'B.tsrx': counter,
				'A.tsrx': importer('A', strong),
				'entry.ts': ENTRY('A'),
			});
			const { compiled, chunks } = await buildFixture(root, ['entry.ts']);
			expect(compiled['A.tsrx'].includes('componentSlotLite(')).toBe(strong);
			expect(run(chunks[0])).toEqual({ text: 'AB1', empty: true });
		}
	});

	it('drops the anchor of a lite call only when its module proves the root holds position', async () => {
		const root = fixture({
			'Leaf.tsrx': `export default function Leaf({ label }) @{ <b>{label as string}</b> }`,
			'Maybe.tsrx': `export default function Maybe({ on }) @{ @if (on) { <q>{'on'}</q> } }`,
			'Host.tsrx': `import Leaf from './Leaf.tsrx';
import Maybe from './Maybe.tsrx';
export default function Host({ on }) @{
	<main>
		<p><Leaf label="a" /><Leaf label="b" /></p>
		<div><Maybe on={on} /><Leaf label="tail" /></div>
	</main>
}`,
			'entry.ts': `import { createRoot, flushSync } from 'octane';
import Host from './Host.tsrx';
export function run(host) {
	const root = createRoot(host);
	root.render(Host, { on: false });
	flushSync(() => root.render(Host, { on: true }));
	const anchored = (element) => [...element.childNodes].some((node) => node.nodeType === 8);
	const result = {
		text: host.textContent,
		anchored: [anchored(host.querySelector('p')), anchored(host.querySelector('div'))],
	};
	root.unmount();
	return result;
}
`,
		});
		const { compiled, chunks } = await buildFixture(root, ['entry.ts']);
		expect(compiled['Host.tsrx']).toContain('componentSlotLite(');
		// Maybe mounts empty, so its later content needs its anchor to land first.
		expect(run(chunks[0])).toEqual({ text: 'abontail', anchored: [false, true] });
	});

	it('builds and renders mutually recursive components', async () => {
		const root = fixture({ ...components(['A', 'B'], true), 'entry.ts': ENTRY('A') });
		const { compiled, chunks } = await buildFixture(root, ['entry.ts']);
		// The entry's import is outside the cycle, so its proof still applies.
		expect(compiled['entry.ts']).toContain('__createVoidRoot');
		// A cut cycle edge proves nothing, so every member keeps a Block.
		expect(compiled['A.tsrx']).not.toContain('componentSlotLite(');
		expect(compiled['B.tsrx']).not.toContain('componentSlotLite(');
		expect(run(chunks[0])).toEqual({ text: 'ABAB', empty: true });
	});

	it('builds and renders a three-component cycle', async () => {
		const root = fixture({ ...components(['A', 'B', 'C'], true), 'entry.ts': ENTRY('A') });
		const { compiled, chunks } = await buildFixture(root, ['entry.ts']);
		expect(compiled['entry.ts']).toContain('__createVoidRoot');
		expect(run(chunks[0])).toEqual({ text: 'ABCA', empty: true });
	});

	it('compiles concurrent entries into one cycle like a single entry', async () => {
		const files = components(['A', 'B'], true);
		const single = await buildFixture(fixture({ ...files, 'entry.ts': ENTRY('A') }), ['entry.ts']);
		const concurrent = await buildFixture(
			fixture({
				...files,
				'entry.ts': ENTRY('A'),
				'other.ts': "export { default as B } from './B.tsrx';\n",
			}),
			['entry.ts', 'other.ts'],
		);
		expect(concurrent.chunks.map((chunk) => chunk.name).sort()).toEqual(['entry.ts', 'other.ts']);
		for (const file of ['entry.ts', 'A.tsrx', 'B.tsrx']) {
			expect(concurrent.compiled[file]).toBe(single.compiled[file]);
		}
	});

	it('proves a shared child for every importer that reaches it concurrently', async () => {
		const section = (name: string) =>
			`import Shared from './Shared.tsrx';\n` +
			`export default function ${name}({ depth }) @{ <section><Shared depth={depth} /></section> }\n`;
		const files = {
			...components(['Shared', 'L1', 'L2', 'L3', 'L4'], false),
			'Left.tsrx': section('Left'),
			'Right.tsrx': section('Right'),
			'Mid.tsrx':
				"import Right from './Right.tsrx';\n" +
				'export default function Mid({ depth }) @{ <article><Right depth={depth} /></article> }\n',
			'Page.tsrx':
				"import Left from './Left.tsrx';\nimport Mid from './Mid.tsrx';\n" +
				'export default function Page({ depth }) @{ <div><Left depth={depth} /><Mid depth={depth} /></div> }\n',
		};
		const shared = await buildFixture(fixture({ ...files, 'entry.ts': ENTRY('Page') }), [
			'entry.ts',
		]);
		// Each importer compiles exactly as it does when it is the child's only importer.
		for (const importer of ['Left', 'Right']) {
			const alone = await buildFixture(fixture({ ...files, 'entry.ts': ENTRY(importer) }), [
				'entry.ts',
			]);
			expect(shared.compiled[`${importer}.tsrx`]).toBe(alone.compiled[`${importer}.tsrx`]);
		}
		expect(run(shared.chunks[0])).toEqual({ text: 'SharedL1L2L3SharedL1L2L3', empty: true });
	});

	it('compiles a cycle the same way whichever member the build reaches first', async () => {
		const files = components(['A', 'B', 'C'], true);
		const outputs = [];
		for (const first of ['A', 'B', 'C']) {
			const root = fixture({ ...files, 'entry.ts': ENTRY(first) });
			const { compiled } = await buildFixture(root, ['entry.ts']);
			outputs.push([compiled['A.tsrx'], compiled['B.tsrx'], compiled['C.tsrx']]);
		}
		expect(outputs[1]).toEqual(outputs[0]);
		expect(outputs[2]).toEqual(outputs[0]);
	});
});

// Vite's own TypeScript transform reprints every `.ts`/`.tsx` module after the
// Octane pre-transform, so a `.tsx` component's final code never equals the
// compiled code byte for byte. The proof compares the parsed program instead,
// and still fails closed when a later transform changes that program. Lite
// exports are void exports vouched for by the same fingerprint, so either proven
// edge at the call site shows the proof survived.
const PROVEN_SLOT = /componentSlot(?:Void|Lite)\(/;
describe(
	'production Vite void-component proofs for TypeScript modules',
	{ timeout: 30_000 },
	() => {
		const files = {
			// Branch returns of distinct host roots lower to a void body.
			'A.tsx':
				"import B from './B.tsx';\n" +
				'export default function A({ depth }: { depth: number }) {\n' +
				'\tif (depth < 0) return <p>none</p>;\n' +
				'\treturn <main><span>A</span><B depth={depth} /></main>;\n' +
				'}\n',
			'B.tsx':
				'export default function B({ depth }: { depth: number }) {\n' +
				'\tif (depth > 9) return <p>deep</p>;\n' +
				'\treturn <section>{String(depth)}</section>;\n' +
				'}\n',
			'entry.ts': `import { createRoot, flushSync } from 'octane';
import A from './A.tsx';
export function run(host) {
	const root = createRoot(host);
	root.render(A, { depth: 3 });
	flushSync(() => {});
	const text = host.textContent;
	root.unmount();
	return { text, empty: host.childNodes.length === 0 };
}
`,
		};

		it('proves void .tsx components after the TypeScript reprint', async () => {
			const { compiled, chunks } = await buildFixture(fixture(files), ['entry.ts']);
			expect(compiled['entry.ts']).toContain('__createVoidRoot');
			expect(compiled['A.tsx']).toMatch(PROVEN_SLOT);
			expect(run(chunks[0])).toEqual({ text: 'A3', empty: true });
		});

		it('keeps the generic paths when a later transform changes the component program', async () => {
			const rewrite: Plugin = {
				name: 'rewrite-component-program',
				transform(code, id) {
					if (id.endsWith('/A.tsx') || id.endsWith('/B.tsx'))
						return `${code}\nexport const rewritten = true;\n`;
				},
			};
			const { compiled, chunks } = await buildFixture(fixture(files), ['entry.ts'], [rewrite]);
			expect(compiled['entry.ts']).not.toContain('__createVoidRoot');
			expect(compiled['entry.ts']).toContain('__createRootDefaultOptions');
			expect(compiled['A.tsx']).not.toMatch(PROVEN_SLOT);
			expect(run(chunks[0])).toEqual({ text: 'A3', empty: true });
		});
	},
);

// Packages commonly expose `.tsrx` components through a plain TypeScript index.
// An exact `export { a as b } from '...'` is a live binding the index cannot
// reassign, so the proof follows it to the module that compiled the component.
describe('production Vite void-component proofs through re-exports', { timeout: 30_000 }, () => {
	const slotOf = (code: string, component: string) =>
		code.match(new RegExp(`_\\$(componentSlot\\w*)\\([^;]*?, ${component},`))?.[1];
	const RUN = `import { createRoot, flushSync } from 'octane';
import { App } from './App.tsrx';
export function run(host) {
	const root = createRoot(host);
	root.render(App, {});
	flushSync(() => {});
	const text = host.textContent;
	root.unmount();
	return { text, empty: host.childNodes.length === 0 };
}
`;

	it('proves components re-exported by plain modules exactly like direct imports', async () => {
		const root = fixture({
			'Leaf.tsrx': `export function Leaf({ label }) @{ <b>{label as string}</b> }
export function Value() { return 'v'; }
export function Swapped() @{ <i>{'s'}</i> }
export function swap() { Swapped = () => 'swapped'; }
`,
			'nested.ts': "export { Leaf } from './Leaf.tsrx';\n",
			'index.ts': `import { Leaf as LocalLeaf } from './Leaf.tsrx';
export { Leaf, Leaf as Renamed, Value, Swapped } from './Leaf.tsrx';
export { Leaf as Deep } from './nested.ts';
export { LocalLeaf };
`,
			'App.tsrx': `import { Leaf as Direct } from './Leaf.tsrx';
import { Leaf, Renamed, Deep, Value, Swapped, LocalLeaf } from './index.ts';
export function App() @{
	<main><Direct label="a" /><Leaf label="b" /><Renamed label="c" /><Deep label="d" /><Value /><Swapped /><LocalLeaf label="e" /></main>
}
`,
			'entry.ts': RUN,
		});
		const { compiled, chunks } = await buildFixture(root, ['entry.ts']);
		const app = compiled['App.tsrx'];
		const direct = slotOf(app, 'Direct');
		expect(direct).toBe('componentSlotLite');
		for (const name of ['Leaf', 'Renamed', 'Deep']) expect(slotOf(app, name)).toBe(direct);
		// A value return, a reassigned export, and an import-then-export binding
		// stay unproven.
		for (const name of ['Value', 'Swapped', 'LocalLeaf'])
			expect(slotOf(app, name)).not.toMatch(/^componentSlot(?:Void|Lite)$/);
		expect(run(chunks[0])).toEqual({ text: 'abcdvse', empty: true });
	});

	it('keeps the generic path when a later transform changes the re-exporting module', async () => {
		const rewrite: Plugin = {
			name: 'rewrite-index',
			transform(code, id) {
				if (id.endsWith('/index.ts')) return "export const Leaf = () => 'replaced';\n";
			},
		};
		const root = fixture({
			'Leaf.tsrx': 'export function Leaf({ label }) @{ <b>{label as string}</b> }\n',
			'index.ts': "export { Leaf } from './Leaf.tsrx';\n",
			'App.tsrx': `import { Leaf } from './index.ts';
export function App() @{ <main><Leaf label="a" /></main> }
`,
			'entry.ts': RUN,
		});
		const { compiled, chunks } = await buildFixture(root, ['entry.ts'], [rewrite]);
		expect(slotOf(compiled['App.tsrx'], 'Leaf')).not.toMatch(/^componentSlot(?:Void|Lite)$/);
		expect(run(chunks[0])).toEqual({ text: 'replaced', empty: true });
	});

	it('builds and renders components that import each other through a barrel', async () => {
		const member = (name: string, next: string) =>
			`import { ${next} } from './index.ts';\n` +
			`export function ${name}({ depth }) @{\n` +
			`\t<main><span>${name}</span>@if (depth > 0) { <${next} depth={depth - 1} /> }</main>\n}\n`;
		const root = fixture({
			'A.tsrx': member('A', 'B'),
			'B.tsrx': member('B', 'A'),
			'index.ts': "export { A } from './A.tsrx';\nexport { B } from './B.tsrx';\n",
			'entry.ts': `import { createRoot, flushSync } from 'octane';
import { A } from './index.ts';
export function run(host) {
	const root = createRoot(host);
	root.render(A, { depth: 3 });
	flushSync(() => {});
	const text = host.textContent;
	root.unmount();
	return { text, empty: host.childNodes.length === 0 };
}
`,
		});
		const { chunks } = await buildFixture(root, ['entry.ts']);
		expect(run(chunks[0])).toEqual({ text: 'ABAB', empty: true });
	});
});

// Leaf's mutable module state never reaches a proof, so a cached call must see
// Impure handed to the prop Slot renders as a value, while Label's call, whose
// callback only reaches an event, keeps its cache and so its in-place edit.
const MEMO_FACT_FILES = {
	'Leaf.tsrx': `let suffix = 'a';
export function setSuffix(next) { suffix = next; }
export function Impure() @{ <i>{('t' + suffix) as string}</i> }
`,
	'Slot.tsrx': `export function Slot(props) @{ <span>{props.content}</span> }
export function Label(props) @{ <em onClick={props.onPick}>{props.item.text as string}</em> }
export function Badge(props) @{ <u>{props.config.icon}</u> }
`,
	'App.tsrx': `import { Impure, setSuffix } from './Leaf.tsrx';
import { Badge, Label, Slot } from './Slot.tsrx';
export function App({ name, item, config }) @{
	<div>
		<Slot content={Impure} />
		<Label item={item} onPick={setSuffix} />
		<Badge config={config} />
		<b>{name as string}</b>
	</div>
}
`,
	'entry.ts': `import { createRoot, flushSync } from 'octane';
import { App } from './App.tsrx';
import { Impure, setSuffix } from './Leaf.tsrx';
export function run(host) {
	const root = createRoot(host);
	const item = { text: 'a' };
	const config = { icon: Impure };
	root.render(App, { name: 'Ada', item, config });
	setSuffix('b');
	item.text = 'b';
	flushSync(() => root.render(App, { name: 'Grace', item, config }));
	const text = host.textContent;
	root.unmount();
	return text;
}
`,
};

describe('production Vite compiler memo facts across imports', { timeout: 30_000 }, () => {
	it('witnesses an imported component handed to a prop, or a member of one, an imported callee renders', async () => {
		const { chunks } = await buildFixture(fixture(MEMO_FACT_FILES), ['entry.ts']);
		expect(run(chunks[0])).toBe('tbatbGrace');
	});
});
