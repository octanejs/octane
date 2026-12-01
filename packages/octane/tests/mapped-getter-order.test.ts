import { expect, it } from 'vitest';
import { renderToString } from 'octane/server';
import { mount } from './_helpers';
import { loadCompiledFixtureSource } from './_server-fixture.js';

const compileOptions = { hmr: false, dev: false, strong: false };

// #2458: an expression-bodied map callback keeps the authored callback's
// cross-row evaluation order when its rows only read getters.
it('reads each keyed row getter in callback order when rows reverse', () => {
	const { App } = loadCompiledFixtureSource(
		`export function App({ rows }) @{
			<ul>{rows.map(row => <li key={row.id} data-marker={row.marker} />)}</ul>
		}`,
		{ id: 'mapped-getter-order.tsrx', mode: 'client', compileOptions },
	);
	let marker = '';
	const rows = ['a', 'b'].map((id) => ({
		get id() {
			marker = id;
			return id;
		},
		get marker() {
			return marker;
		},
	}));
	const root = mount(App, { rows });
	const markers = () => root.findAll('li').map((row) => row.getAttribute('data-marker'));
	try {
		const [first, second] = root.findAll('li');
		expect(markers()).toEqual(['a', 'b']);
		root.update(App, { rows: [...rows].reverse() });
		expect(root.findAll('li')).toEqual([second, first]);
		expect(markers()).toEqual(['b', 'a']);
	} finally {
		root.unmount();
	}
});

it('reads every ordinal row getter before serializing the first child', () => {
	const { App } = loadCompiledFixtureSource(
		`function Child({ value }) {
			if (value === 0) throw Error('first child');
			return <li />;
		}
		export function App({ rows }) @{
			<ul>{rows.map((row, i) => <Child key={i} value={row.label} />)}</ul>
		}`,
		{ id: 'mapped-getter-order-ssr.tsrx', mode: 'server', compileOptions },
	);
	const rows = [
		{
			get label() {
				return 0;
			},
		},
		{
			get label() {
				throw Error('second callback');
			},
		},
	];
	expect(() => renderToString(App, { rows })).toThrow('second callback');
});
