// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import { createWriterRecorder } from './_valdi-writer.js';

function fixture(source: string, dev: boolean, abi: number, templates = true) {
	const recorder = createWriterRecorder(abi);
	const { jsx, defineValdiComponent } = recorder.adapter;
	const names: (string | undefined)[] = [];
	const singles: unknown[] = [];
	const marked = new Set<unknown>();
	const adapter = {
		...recorder.adapter,
		defineValdiComponent(
			body: Parameters<typeof defineValdiComponent>[0],
			options: { name?: string; hasHooks: boolean },
		) {
			names.push(options.name);
			return defineValdiComponent(body, options);
		},
		markValdiTemplate(fn: () => unknown) {
			marked.add(fn);
			return fn;
		},
		createValdiChildren(render: () => void) {
			return { render };
		},
		jsx: {
			...jsx,
			renderOnlyText(prototype: Parameters<typeof jsx.renderText>[0], value: unknown) {
				singles.push(value);
				if (typeof value === 'function' && marked.has(value)) value = value();
				if (value && typeof value === 'object' && 'render' in value) {
					(value as { render(): void }).render();
				} else {
					jsx.renderText(prototype, value, undefined);
				}
			},
		},
	};
	const capabilities = ['host-text-site', 'component-runtime'];
	if (templates) capabilities.push('template-children');
	const module = loadCompiledFixtureSource(source, {
		id: '/src/Scene.tsrx',
		mode: 'client',
		compileOptions: {
			dev,
			hmr: false,
			renderer: {
				id: 'native',
				module: '@test/adapter',
				target: 'valdi',
				text: 'host',
				server: 'unsupported',
				capabilities,
			},
		},
		runtimeModules: { '@test/adapter': adapter },
	});
	return { ...recorder, module, names, singles, marked };
}

describe.each([false, true])('Valdi template children in dev=%s', (dev) => {
	it('evaluates a lone child at each receiving site only when opted in', () => {
		const source = `
			function Skip() @{ <empty /> }
			function Twice({ children }) @{ <pair><a>{children}</a><b>{children}</b></pair> }
			export function Scene({ read }) @{
				<view>
					<Skip>{read('unused')}</Skip>
					<Twice>{read('child')}</Twice>
					<Twice children={read('prop')} />
				</view>
			}`;
		for (const templates of [false, true]) {
			const { render, module } = fixture(source, dev, templates ? 6 : 4, templates);
			const reads: string[] = [];
			const [root] = render(module['Scene'], { read: (site: string) => reads.push(site) });
			expect(reads).toEqual(templates ? ['child', 'child', 'prop'] : ['unused', 'child', 'prop']);
			const values = root.children
				.slice(1)
				.map((pair) => pair.children.map((site) => site.children[0].props['value']));
			expect(values).toEqual([templates ? [1, 2] : [2, 2], [3, 3]]);
		}
	});

	it('keeps inline render props and named JSX helpers callable as lone children', () => {
		const { render, module } = fixture(
			`
			function Slot({ children }) @{ <wrap>{children('item')}</wrap> }
			export function Scene() {
				function named(value) { return <badge value={value} />; }
				return <view>
					<Slot>{value => value}</Slot>
					<Slot>{named}</Slot>
					<Slot>{((value: string) => value) satisfies (value: string) => string}</Slot>
					<Slot>{((value: string) => value) as (value: string) => string}</Slot>
				</view>;
			}`,
			dev,
			6,
		);
		const [root] = render(module['Scene'], {});
		expect(root.children.map((site) => site.children[0].props['value'])).toEqual([
			'item',
			'item',
			'item',
			'item',
		]);
	});

	it('selects the single text site only when the adapter opts in', () => {
		const input = `export const Scene = p => <view><a>{p.value}</a><b>left{p.value}</b></view>`;
		const old = fixture(input, dev, 4, false);
		const current = fixture(input, dev, 6);
		expect(current.names).toEqual(['Scene']);
		expect(old.names).toEqual([undefined]);
		expect(current.render(current.module['Scene'], { value: 7 })).toEqual(
			old.render(old.module['Scene'], { value: 7 }),
		);
		expect(old.singles).toEqual([]);
		expect(current.singles).toEqual([7]);
		expect(() => fixture(input, dev, 5)).toThrow(/Unsupported writer ABI 6/);
	});

	it('keeps earlier ABIs for modules that do not pass templates as values', () => {
		const bare = fixture('export default function () { return <view />; }', dev, 4);
		expect(bare.names).toEqual(['default']);
		const direct = fixture('export function Scene() @{ <frame>{() => <badge />}</frame> }', dev, 6);
		expect(direct.render(direct.module['Scene'], {})[0].children[0].tag).toBe('badge');
	});

	it('marks conditional templates but keeps exported descriptors and parameterized callbacks callable', () => {
		const { module, marked } = fixture(
			`
			export function frame() { return <view />; }
			export const slots = (on) => [frame, () => on ? [<label />] : null, (x) => <badge value={x} />];
		`,
			dev,
			7,
		);
		const [first, second, third] = module['slots'](true);
		expect(first).toBe(module['frame']);
		expect([first, second, third].map((fn) => marked.has(fn))).toEqual([false, true, false]);
	});

	it('recognizes local JSX aliases without following shadowed names or circular bindings', () => {
		const { render, module, marked } = fixture(
			`import { useCallback } from 'octane';
			function Outlet({ a, b, c, event }) @{ <view onTap={event}><a>{a}</a><b>{b}</b><c>{c}</c></view> }
			export function Scene({ value, notify }) {
				const child = <badge />;
				const a = () => { const tile = <tile />; const alias = tile; return alias; };
				const b = useCallback(() => { const title = <title value={value} />; return title; });
				const event = () => {
					if (false) { const x = y; const y = x; return x; }
					const marker = <alert />;
					const child = notify(marker);
					return marker && child;
				};
				return <Outlet a={a} b={b} c={() => child} event={event} />;
			}`,
			dev,
			7,
		);
		for (const value of [1, 2]) {
			const [root] = render(module['Scene'], { value, notify: () => 'opened' });
			expect(root.children.map((site) => site.children[0].tag)).toEqual(['tile', 'title', 'badge']);
			expect(root.children[1].children[0].props['value']).toBe(value);
			expect(marked.has(root.props['onTap'])).toBe(false);
			expect(root.props['onTap']()).toBe('opened');
		}
	});

	it('marks a hoisted template and memoized template but leaves an event callable alone', () => {
		const input = `import { useCallback } from 'octane';
			function Outlet({ first, second, event }) @{
				<view onTap={event}><a>{first}</a><b>{second}</b></view>
			}
			export function Scene({ value, notify }) {
				const second = useCallback(() => <label value={value} />);
				return <Outlet first={first} second={second} event={() => notify(<label />)} />;
				function first() { return <badge />; }
			}`;
		expect(() => fixture(input, dev, 6)).toThrow(/Unsupported writer ABI 7/);
		const { render, module, marked, singles } = fixture(input, dev, 7);
		const notify = () => {};
		for (const value of [1, 1, 2]) {
			const [root] = render(module['Scene'], { value, notify });
			expect(marked.has(root.props['onTap'])).toBe(false);
			expect(root.children[0].children[0].tag).toBe('badge');
			expect(root.children[1].children[0].props['value']).toBe(value);
		}
		expect(singles[1]).toBe(singles[3]);
		expect(singles[3]).not.toBe(singles[5]);
	});
});
