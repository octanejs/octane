import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compile } from 'octane/compiler';
import { renderToString } from 'octane/server';
import { act, createRoot, hydrateRoot } from '../../src/index.js';
import { evaluateCompiledFixtureCode, loadServerFixture } from '../_server-fixture.js';
import * as client from './_fixtures/split-hydrate-in-value.tsrx';

const server = loadServerFixture(
	'packages/octane/tests/hydration/_fixtures/split-hydrate-in-value.tsrx',
);
const cases = Object.keys(client) as (keyof typeof client)[];

let container: HTMLElement;
beforeEach(() => {
	container = document.createElement('div');
	document.body.append(container);
});
afterEach(() => container.remove());

const waitForPart = (onHydrated: ReturnType<typeof vi.fn>, times = 1) =>
	vi.waitFor(
		async () => {
			await act(async () => {});
			expect(onHydrated).toHaveBeenCalledTimes(times);
		},
		{ timeout: 8000 },
	);

describe('a <Hydrate> in JSX that is a value', () => {
	it.each(cases)(
		'%s keeps its server HTML, the typed text, the focus and the click',
		async (name) => {
			const onHydrated = vi.fn();
			const onPress = vi.fn();
			const props = { items: ['a'], onPress, onHydrated };
			container.innerHTML = renderToString(server[name], props).html;
			const text = container.textContent;
			const nodes = [...container.querySelectorAll('main, section, div, p, input, button, em')];
			const input = container.querySelector('input')!;
			input.value = 'typed';
			input.focus();
			const errors: unknown[] = [];
			let root!: ReturnType<typeof hydrateRoot>;
			await act(async () => {
				root = hydrateRoot(container, client[name], props, {
					onRecoverableError: (error) => errors.push(error),
				});
			});
			await act(async () => container.querySelector('button')!.click());
			await waitForPart(onHydrated);

			expect(errors).toEqual([]);
			expect([...container.querySelectorAll('main, section, div, p, input, button, em')]).toEqual(
				nodes,
			);
			expect(container.querySelector('input')).toBe(input);
			expect(input.value).toBe('typed');
			expect(document.activeElement).toBe(input);
			expect(container.textContent).toBe(text);
			expect(onPress.mock.calls).toEqual([['a']]);

			await act(async () => root.render(client[name], { ...props, items: ['a', 'b'] }));
			expect(container.querySelector('input')).toBe(input);
			await act(async () => container.querySelector('button')!.click());
			expect(onPress.mock.calls).toEqual([['a'], ['a']]);
			root.unmount();
			expect(container.childNodes).toHaveLength(0);
		},
	);

	it('shows variables as they were when the JSX was created', () => {
		const props = { items: ['a', 'b'], onPress() {}, onHydrated() {} };
		const text = (name: keyof typeof client) => {
			container.innerHTML = renderToString(server[name], props).html;
			return [...container.querySelectorAll('p')].map((p) => p.textContent);
		};
		expect(text('CountedRows')).toEqual(['1', '2']);
		expect(text('CountedParts')).toEqual(['1.1', '2.2']);
		expect(text('LoopVariable')).toEqual(['0', '1']);
		expect(text('ChangedParameter')).toEqual(['a', 'b']);
		expect(text('ModuleCount')).toEqual(['1', '2']);
		expect(text('LabelBelow')).toEqual(['a', 'a']);
		expect(text('ChangedLabelBelow')).toEqual(['a!', 'a!']);
		expect(text('ModuleLevelRows')).toEqual(['1']);
		expect(text('ModuleUnitRows')).toEqual(['akg']);
		expect(text('ModuleSizeRows')).toEqual(['aXL']);
	});

	it('renders a part on the server that uses a constant from further down', () => {
		const source = `import { Hydrate } from 'octane';
import { interaction } from 'octane/hydration';
export function App({ items }) {
	const rows = items.map((item) => (
		<Hydrate key={item} when={interaction()}><p>{label}{item}</p><b>{item}</b></Hydrate>
	));
	const label = 'Row ' + items.length;
	return <main>{rows}</main>;
}`;
		const { App } = evaluateCompiledFixtureCode<any>(
			compile(source, '/src/App.tsrx', { mode: 'server' }).code,
			'/src/App.tsrx',
			'server',
			undefined,
		);
		container.innerHTML = renderToString(App, { items: ['a'] }).html;
		expect(container.textContent).toBe('Row 1aa');
	});

	it.each(cases)('%s shows the same text when it renders without server HTML', async (name) => {
		const onHydrated = vi.fn();
		const onPress = vi.fn();
		const props = { items: ['a'], onPress, onHydrated };
		const expected = document.createElement('div');
		expected.innerHTML = renderToString(server[name], props).html;
		const root = createRoot(container);
		await act(async () => root.render(client[name], props));
		await waitForPart(onHydrated);

		await vi.waitFor(async () => {
			await act(async () => {});
			expect(container.textContent).toBe(expected.textContent);
		});
		await act(async () => container.querySelector('button')!.click());
		expect(onPress.mock.calls).toEqual([['a']]);
		root.unmount();
		expect(container.childNodes).toHaveLength(0);
	});
});
