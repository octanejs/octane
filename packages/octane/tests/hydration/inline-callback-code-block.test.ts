import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, flushSync, hydrateRoot } from '../../src/index.js';
import * as ServerRT from 'octane/server';
import { loadCompiledFixtureSource, type CompiledFixtureModule } from '../_server-fixture.js';

// `@{ … }` is shorthand for returning JSX, so `(x) => @{ <li /> }` means
// `(x) => <li />`. A template function handed to other code, as a call argument,
// a component prop, an only child or a method, may be called by that code, like
// `Array.prototype.map` calling it with `(item, index, array)` or a component
// calling `props.row(x)`, so it must return a JSX value there and render exactly
// what its returned-JSX twin renders: on a client mount and update, on the
// server, and through hydration of that server markup. A component that renders
// the prop or the child instead keeps rendering it, as do positions where the
// runtime renders the function itself, such as a `memo` or `createElement`
// component.

type Props = { xs: string[] };

interface Case {
	/** The module, written with the `@{ … }` function. */
	block: string;
	/** The same module, written with the function's returned-JSX form. */
	returned: string;
	/** The markup, without range markers, that `H` renders for each state. */
	html: (xs: string[]) => string;
}

const section = (inner: string) => `<section>${inner}<b>x</b></section>`;
const items = (xs: string[]) => `<ul>${xs.map((x) => `<li>${x}</li>`).join('')}</ul>`;

const CASES: Record<string, Case> = {
	'an arrow passed to map': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x) => @{ <li key={x}>{x}</li> })}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x) => <li key={x}>{x}</li>)}</ul><b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'a function expression passed to map': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map(function (x: string) @{ <li key={x}>{x}</li> })}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map(function (x: string) {
		return <li key={x}>{x}</li>;
	})}</ul><b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'an arrow with setup passed to map': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x, i) => @{
		const label = x.toUpperCase() + i;
		<li key={x}>{label}</li>
	})}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x, i) => {
		const label = x.toUpperCase() + i;
		return <li key={x}>{label}</li>;
	})}</ul><b>x</b></section>
}`,
		html: (xs) =>
			section(`<ul>${xs.map((x, i) => `<li>${x.toUpperCase()}${i}</li>`).join('')}</ul>`),
	},
	'an arrow with an early return passed to map': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x) => @{
		if (x === 'b') return null;
		<li key={x}>{x}</li>
	})}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x) => {
		if (x === 'b') return null;
		return <li key={x}>{x}</li>;
	})}</ul><b>x</b></section>
}`,
		html: (xs) => section(items(xs.filter((x) => x !== 'b'))),
	},
	'an arrow rendering a directive passed to map': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x) => @{
		<li key={x}>
			@if (x === 'a') {
				<i>{x}</i>
			} @else {
				<em>{x}</em>
			}
		</li>
	})}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x) => <li key={x}>
		@if (x === 'a') {
			<i>{x}</i>
		} @else {
			<em>{x}</em>
		}
	</li>)}</ul><b>x</b></section>
}`,
		html: (xs) =>
			section(
				`<ul>${xs.map((x) => (x === 'a' ? `<li><i>${x}</i></li>` : `<li><em>${x}</em></li>`)).join('')}</ul>`,
			),
	},
	'an arrow passed to flatMap': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.flatMap((x) => @{ <li key={x}>{x}</li> })}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.flatMap((x) => <li key={x}>{x}</li>)}</ul><b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'an arrow passed to an optional map call': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs?.map((x) => @{ <li key={x}>{x}</li> })}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs?.map((x) => <li key={x}>{x}</li>)}</ul><b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'a parenthesized, asserted arrow passed to map': {
		block: `import type { OctaneNode } from 'octane';
export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map(((x: string) => @{ <li key={x}>{x}</li> }) as (x: string) => OctaneNode)}</ul><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map(((x: string) => <li key={x}>{x}</li>) as (x: string) => OctaneNode)}</ul><b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'an arrow nested in a mapped arrow': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x) => @{
		<li key={x}>{[x, x + '!'].map((y) => @{ <i key={y}>{y}</i> })}</li>
	})}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{props.xs.map((x) => <li key={x}>{[x, x + '!'].map((y) => <i key={y}>{y}</i>)}</li>)}</ul><b>x</b></section>
}`,
		html: (xs) => section(`<ul>${xs.map((x) => `<li><i>${x}</i><i>${x}!</i></li>`).join('')}</ul>`),
	},
	'an arrow passed to a user function': {
		block: `import type { OctaneNode } from 'octane';
const run = (render: (xs: string[]) => OctaneNode, xs: string[]) => render(xs);
export function H(props: { xs: string[] }) @{
	<section>{run((xs) => @{ <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul> }, props.xs)}<b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
const run = (render: (xs: string[]) => OctaneNode, xs: string[]) => render(xs);
export function H(props: { xs: string[] }) @{
	<section>{run((xs) => <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul>, props.xs)}<b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'an arrow passed to a constructor': {
		block: `import type { OctaneNode } from 'octane';
class Renderer {
	render: (xs: string[]) => OctaneNode;
	constructor(render: (xs: string[]) => OctaneNode) {
		this.render = render;
	}
}
export function H(props: { xs: string[] }) @{
	const renderer = new Renderer((xs) => @{ <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul> });
	<section>{renderer.render(props.xs)}<b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
class Renderer {
	render: (xs: string[]) => OctaneNode;
	constructor(render: (xs: string[]) => OctaneNode) {
		this.render = render;
	}
}
export function H(props: { xs: string[] }) @{
	const renderer = new Renderer((xs) => <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul>);
	<section>{renderer.render(props.xs)}<b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'an arrow passed to useMemo': {
		block: `import { useMemo } from 'octane';
export function H(props: { xs: string[] }) @{
	const list = useMemo(() => @{ <ul>{props.xs.map((x) => <li key={x}>{x}</li>)}</ul> }, [props.xs]);
	<section>{list}<b>x</b></section>
}`,
		returned: `import { useMemo } from 'octane';
export function H(props: { xs: string[] }) @{
	const list = useMemo(() => <ul>{props.xs.map((x) => <li key={x}>{x}</li>)}</ul>, [props.xs]);
	<section>{list}<b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'a map callback in a module-level function': {
		block: `function list(xs: string[]) {
	return <ul>{xs.map((x) => @{ <li key={x}>{x}</li> })}</ul>;
}
export function H(props: { xs: string[] }) @{
	<section>{list(props.xs)}<b>x</b></section>
}`,
		returned: `function list(xs: string[]) {
	return <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul>;
}
export function H(props: { xs: string[] }) @{
	<section>{list(props.xs)}<b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'a map callback in a returned-JSX component': {
		block: `export function H(props: { xs: string[] }) {
	return <section><ul>{props.xs.map((x) => @{ <li key={x}>{x}</li> })}</ul><b>x</b></section>;
}`,
		returned: `export function H(props: { xs: string[] }) {
	return <section><ul>{props.xs.map((x) => <li key={x}>{x}</li>)}</ul><b>x</b></section>;
}`,
		html: (xs) => section(items(xs)),
	},
	'a map callback at module scope': {
		block: `const FIXED = ['p', 'q'].map((x) => @{ <li key={x}>{x}</li> });
export function H(props: { xs: string[] }) @{
	<section><ul>{FIXED}</ul>{props.xs.length as number}<b>x</b></section>
}`,
		returned: `const FIXED = ['p', 'q'].map((x) => <li key={x}>{x}</li>);
export function H(props: { xs: string[] }) @{
	<section><ul>{FIXED}</ul>{props.xs.length as number}<b>x</b></section>
}`,
		html: (xs) => section(`${items(['p', 'q'])}${xs.length}`),
	},
	// A named helper that escapes to a call, beyond the `map(helper)` shape.
	'a helper passed to flatMap': {
		block: `export function H(props: { xs: string[] }) @{
	const row = (x: string) => @{ <li key={x}>{x}</li> };
	<section><ul>{props.xs.flatMap(row)}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	const row = (x: string) => <li key={x}>{x}</li>;
	<section><ul>{props.xs.flatMap(row)}</ul><b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'a helper passed to a user function': {
		block: `import type { OctaneNode } from 'octane';
const run = (render: (xs: string[]) => OctaneNode, xs: string[]) => render(xs);
export function H(props: { xs: string[] }) @{
	function list(xs: string[]) @{ <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul> }
	<section>{run(list, props.xs)}<b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
const run = (render: (xs: string[]) => OctaneNode, xs: string[]) => render(xs);
export function H(props: { xs: string[] }) @{
	function list(xs: string[]) {
		return <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul>;
	}
	<section>{run(list, props.xs)}<b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	// A component prop reaches code the compiler cannot see, which may call it.
	'an arrow render prop that the component calls': {
		block: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs} row={(x) => @{ <i>{x}</i> }} /><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs} row={(x) => <i>{x}</i>} /><b>x</b></section>
}`,
		html: (xs) => section(`<ul>${xs.map((x) => `<li><i>${x}</i></li>`).join('')}</ul>`),
	},
	'an arrow render prop that a Strong component calls': {
		block: `"use strong";
import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs} row={(x) => @{ <i>{x}</i> }} /><b>x</b></section>
}`,
		returned: `"use strong";
import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs} row={(x) => <i>{x}</i>} /><b>x</b></section>
}`,
		html: (xs) => section(`<ul>${xs.map((x) => `<li><i>${x}</i></li>`).join('')}</ul>`),
	},
	'a parameterless render prop that the component calls': {
		block: `import type { OctaneNode } from 'octane';
function Frame(props: { body: () => OctaneNode }) @{
	<div>{props.body()}</div>
}
export function H(props: { xs: string[] }) @{
	<section><Frame body={() => @{ <i>{props.xs.join('+')}</i> }} /><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Frame(props: { body: () => OctaneNode }) @{
	<div>{props.body()}</div>
}
export function H(props: { xs: string[] }) @{
	<section><Frame body={() => <i>{props.xs.join('+')}</i>} /><b>x</b></section>
}`,
		html: (xs) => section(`<div><i>${xs.join('+')}</i></div>`),
	},
	'a helper passed as a render prop that the component calls': {
		block: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	const row = (x: string) => @{
		const label = x.toUpperCase();
		<i>{label}</i>
	};
	<section><Each xs={props.xs} row={row} /><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	const row = (x: string) => {
		const label = x.toUpperCase();
		return <i>{label}</i>;
	};
	<section><Each xs={props.xs} row={row} /><b>x</b></section>
}`,
		html: (xs) =>
			section(`<ul>${xs.map((x) => `<li><i>${x.toUpperCase()}</i></li>`).join('')}</ul>`),
	},
	'a render prop whose directives read its parameter, called by the component': {
		block: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section>
		<Each
			xs={props.xs}
			row={(x) => @{
				@if (x === props.xs[0]) {
					<b>{x}</b>
				} @else {
					@for (const c of [x, x + x]; key c) {
						<i>{c}</i>
					}
				}
			}}
		/>
		<b>x</b>
	</section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section>
		<Each
			xs={props.xs}
			row={(x) =>
				x === props.xs[0] ? <b>{x}</b> : [x, x + x].map((c) => <i key={c}>{c}</i>)
			}
		/>
		<b>x</b>
	</section>
}`,
		html: (xs) =>
			section(
				`<ul>${xs.map((x, i) => `<li>${i === 0 ? `<b>${x}</b>` : `<i>${x}</i><i>${x + x}</i>`}</li>`).join('')}</ul>`,
			),
	},
	'a helper whose directives read its parameter, passed as a render prop and called': {
		block: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	const row = (x: string) => @{
		const label = x.toUpperCase();
		@if (x === props.xs[0]) {
			<b>{label}</b>
		} @else {
			<i>{label}</i>
		}
	};
	<section><Each xs={props.xs} row={row} /><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	const row = (x: string) => {
		const label = x.toUpperCase();
		return x === props.xs[0] ? <b>{label}</b> : <i>{label}</i>;
	};
	<section><Each xs={props.xs} row={row} /><b>x</b></section>
}`,
		html: (xs) =>
			section(
				`<ul>${xs.map((x, i) => `<li>${i === 0 ? `<b>${x.toUpperCase()}</b>` : `<i>${x.toUpperCase()}</i>`}</li>`).join('')}</ul>`,
			),
	},
	'a render prop helper in a returned-JSX component': {
		block: `import type { OctaneNode } from 'octane';
function Frame(props: { xs: string[]; body: (xs: string[]) => OctaneNode }) @{
	<div>{props.body(props.xs)}</div>
}
export function H(props: { xs: string[] }) {
	function body(xs: string[]) @{ <i>{xs.join('+')}</i> }
	return <section><Frame xs={props.xs} body={body} /><b>x</b></section>;
}`,
		returned: `import type { OctaneNode } from 'octane';
function Frame(props: { xs: string[]; body: (xs: string[]) => OctaneNode }) @{
	<div>{props.body(props.xs)}</div>
}
export function H(props: { xs: string[] }) {
	function body(xs: string[]) {
		return <i>{xs.join('+')}</i>;
	}
	return <section><Frame xs={props.xs} body={body} /><b>x</b></section>;
}`,
		html: (xs) => section(`<div><i>${xs.join('+')}</i></div>`),
	},
	'an arrow called at once': {
		block: `export function H(props: { xs: string[] }) @{
	<section>{((xs: string[]) => @{ <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul> })(props.xs)}<b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section>{((xs: string[]) => <ul>{xs.map((x) => <li key={x}>{x}</li>)}</ul>)(props.xs)}<b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	'an arrow with setup called at once in a returned-JSX component': {
		block: `export function H(props: { xs: string[] }) {
	return <section>{(() => @{
		const label = props.xs.join('+');
		<i>{label}</i>
	})()}<b>x</b></section>;
}`,
		returned: `export function H(props: { xs: string[] }) {
	return <section>{(() => {
		const label = props.xs.join('+');
		return <i>{label}</i>;
	})()}<b>x</b></section>;
}`,
		html: (xs) => section(`<i>${xs.join('+')}</i>`),
	},
	'a function child that the component calls': {
		block: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; children: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.children(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs}>{(x: string) => @{ <i>{x}</i> }}</Each><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; children: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.children(x)}</li>
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs}>{(x: string) => <i>{x}</i>}</Each><b>x</b></section>
}`,
		html: (xs) => section(`<ul>${xs.map((x) => `<li><i>${x}</i></li>`).join('')}</ul>`),
	},
	'a method of an object': {
		block: `export function H(props: { xs: string[] }) @{
	const column = { title: 'n', cell: (x: string) => @{ <i>{x}</i> } };
	<section><u>{column.title}</u>{column.cell(props.xs[0])}<b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	const column = { title: 'n', cell: (x: string) => <i>{x}</i> };
	<section><u>{column.title}</u>{column.cell(props.xs[0])}<b>x</b></section>
}`,
		html: (xs) => section(`<u>n</u><i>${xs[0]}</i>`),
	},
	'a shorthand method of a module-level object': {
		block: `const column = {
	title: 'n',
	cell(x: string) @{ <i>{x + this.title}</i> },
};
export function H(props: { xs: string[] }) @{
	<section>{column.cell(props.xs[0])}<b>x</b></section>
}`,
		returned: `const column = {
	title: 'n',
	cell(x: string) {
		return <i>{x + this.title}</i>;
	},
};
export function H(props: { xs: string[] }) @{
	<section>{column.cell(props.xs[0])}<b>x</b></section>
}`,
		html: (xs) => section(`<i>${xs[0]}n</i>`),
	},
	'a helper passed as a method': {
		block: `export function H(props: { xs: string[] }) @{
	const cell = (x: string) => @{ <i>{x}</i> };
	const column = { cell };
	<section>{column.cell(props.xs[0])}<b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	const cell = (x: string) => <i>{x}</i>;
	const column = { cell };
	<section>{column.cell(props.xs[0])}<b>x</b></section>
}`,
		html: (xs) => section(`<i>${xs[0]}</i>`),
	},
	// The hook runs in the component that calls the function and keeps its state.
	'a render prop with a hook that the component calls': {
		block: `import { useState, type OctaneNode } from 'octane';
function Frame(props: { body: () => OctaneNode }) @{
	<div>{props.body()}</div>
}
export function H(props: { xs: string[] }) @{
	<section>
		<Frame
			body={() => @{
				const [size] = useState(() => props.xs.length);
				<i>{props.xs.join('+') + size}</i>
			}}
		/>
		<b>x</b>
	</section>
}`,
		returned: `import { useState, type OctaneNode } from 'octane';
function Frame(props: { body: () => OctaneNode }) @{
	<div>{props.body()}</div>
}
export function H(props: { xs: string[] }) @{
	<section>
		<Frame
			body={() => {
				const [size] = useState(() => props.xs.length);
				return <i>{props.xs.join('+') + size}</i>;
			}}
		/>
		<b>x</b>
	</section>
}`,
		html: (xs) => section(`<div><i>${xs.join('+')}2</i></div>`),
	},
	'a module-level helper passed as a render prop that the component calls': {
		block: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
const row = (x: string) => @{ <i>{x}</i> };
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs} row={row} /><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (x: string) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<li>{props.row(x)}</li>
		}
	</ul>
}
const row = (x: string) => <i>{x}</i>;
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs} row={row} /><b>x</b></section>
}`,
		html: (xs) => section(`<ul>${xs.map((x) => `<li><i>${x}</i></li>`).join('')}</ul>`),
	},
	// Nothing calls this one. Its directive has no body to compile helpers into.
	'a method in a parameter default whose block renders a directive': {
		block: `export function H({ xs, cell = { row: (x: string) => @{ @if (x) { <i>{x}</i> } } } }: { xs: string[]; cell?: object }) @{
	<section><i>{xs[0] + typeof cell}</i><b>x</b></section>
}`,
		returned: `export function H({ xs, cell = {} }: { xs: string[]; cell?: object }) @{
	<section><i>{xs[0] + typeof cell}</i><b>x</b></section>
}`,
		html: (xs) => section(`<i>${xs[0]}object</i>`),
	},
	'a render prop that the component renders as a child': {
		block: `import type { OctaneNode } from 'octane';
function Slot(props: { content: OctaneNode }) @{
	<div>{props.content}</div>
}
export function H(props: { xs: string[] }) @{
	<section><Slot content={() => @{ <i>{props.xs.join('+')}</i> }} /><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Slot(props: { content: OctaneNode }) @{
	<div>{props.content}</div>
}
export function H(props: { xs: string[] }) @{
	<section><Slot content={() => <i>{props.xs.join('+')}</i>} /><b>x</b></section>
}`,
		html: (xs) => section(`<div><i>${xs.join('+')}</i></div>`),
	},
	'a render prop helper that a returned-JSX component renders as a child': {
		block: `import type { OctaneNode } from 'octane';
function Slot(props: { content: OctaneNode }) @{
	<div>{props.content}</div>
}
export function H(props: { xs: string[] }) {
	function body() @{ <i>{props.xs.join('+')}</i> }
	return <section><Slot content={body} /><b>x</b></section>;
}`,
		returned: `import type { OctaneNode } from 'octane';
function Slot(props: { content: OctaneNode }) @{
	<div>{props.content}</div>
}
export function H(props: { xs: string[] }) {
	function body() {
		return <i>{props.xs.join('+')}</i>;
	}
	return <section><Slot content={body} /><b>x</b></section>;
}`,
		html: (xs) => section(`<div><i>${xs.join('+')}</i></div>`),
	},
	'a render prop': {
		block: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (row: { x: string }) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<props.row x={x} />
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs} row={(row) => @{ <li>{row.x}</li> }} /><b>x</b></section>
}`,
		returned: `import type { OctaneNode } from 'octane';
function Each(props: { xs: string[]; row: (row: { x: string }) => OctaneNode }) @{
	<ul>
		@for (const x of props.xs; key x) {
			<props.row x={x} />
		}
	</ul>
}
export function H(props: { xs: string[] }) @{
	<section><Each xs={props.xs} row={(row) => <li>{row.x}</li>} /><b>x</b></section>
}`,
		html: (xs) => section(items(xs)),
	},
	// The runtime renders these functions itself, beside the calls above.
	'a render-function child': {
		block: `export function H(props: { xs: string[] }) @{
	<section><ul>{() => @{ <li>{props.xs.join('+')}</li> }}</ul><b>x</b></section>
}`,
		returned: `export function H(props: { xs: string[] }) @{
	<section><ul>{() => <li>{props.xs.join('+')}</li>}</ul><b>x</b></section>
}`,
		html: (xs) => section(`<ul><li>${xs.join('+')}</li></ul>`),
	},
	'a memo component': {
		block: `import { memo } from 'octane';
const Row = memo((row: { x: string }) => @{ <li>{row.x}</li> });
export function H(props: { xs: string[] }) @{
	<section>
		<ul>
			@for (const x of props.xs; key x) {
				<Row x={x} />
			}
		</ul>
		<b>x</b>
	</section>
}`,
		returned: `import { memo } from 'octane';
const Row = memo((row: { x: string }) => <li>{row.x}</li>);
export function H(props: { xs: string[] }) @{
	<section>
		<ul>
			@for (const x of props.xs; key x) {
				<Row x={x} />
			}
		</ul>
		<b>x</b>
	</section>
}`,
		html: (xs) => section(items(xs)),
	},
	'a createElement component and child': {
		block: `import { createElement } from 'octane';
export function H(props: { xs: string[] }) @{
	<section>
		{createElement((list: { xs: string[] }) => @{ <ul>{list.xs.map((x) => <li key={x}>{x}</li>)}</ul> }, { xs: props.xs })}
		{createElement('p', null, () => @{ <i>{props.xs.join('+')}</i> })}
		<b>x</b>
	</section>
}`,
		returned: `import { createElement } from 'octane';
export function H(props: { xs: string[] }) @{
	<section>
		{createElement((list: { xs: string[] }) => <ul>{list.xs.map((x) => <li key={x}>{x}</li>)}</ul>, { xs: props.xs })}
		{createElement('p', null, () => <i>{props.xs.join('+')}</i>)}
		<b>x</b>
	</section>
}`,
		html: (xs) => section(`${items(xs)}<p><i>${xs.join('+')}</i></p>`),
	},
};

const STATES: Props[] = [{ xs: ['a', 'b'] }, { xs: ['c', 'a'] }];

const containers: HTMLElement[] = [];
afterEach(() => {
	for (const container of containers.splice(0)) container.remove();
	vi.restoreAllMocks();
});

function newContainer(): HTMLElement {
	const container = document.createElement('div');
	document.body.appendChild(container);
	containers.push(container);
	return container;
}

// Hydration and range markers are not part of the rendered content.
const content = (html: string) => html.replace(/<!--[^]*?-->/g, '');

interface Compiled {
	client: CompiledFixtureModule;
	server: CompiledFixtureModule;
}

function load(source: string, id: string, dev: boolean): Compiled {
	const compileOptions = { dev };
	return {
		client: loadCompiledFixtureSource(source, { id, mode: 'client', compileOptions }),
		server: loadCompiledFixtureSource(source, { id, mode: 'server', compileOptions }),
	};
}

function serverHtml(compiled: Compiled, props: Props): string {
	return ServerRT.renderToString(compiled.server.H, props).html;
}

function mount(compiled: Compiled) {
	const container = newContainer();
	const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
	const root = createRoot(container);
	const seen: string[] = [];
	for (const props of STATES) {
		flushSync(() => root.render(compiled.client.H, props));
		seen.push(content(container.innerHTML));
	}
	root.unmount();
	return { seen, errors: errors.mock.calls };
}

async function hydrate(compiled: Compiled) {
	const container = newContainer();
	container.innerHTML = serverHtml(compiled, STATES[0]);
	const serverElements = Array.from(container.querySelectorAll('*'));
	const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
	const recoverable: unknown[] = [];
	const root = hydrateRoot(container, compiled.client.H, STATES[0], {
		onRecoverableError: (error) => recoverable.push(error),
	});
	await act(() => {});
	const hydrated = content(container.innerHTML);
	const hydratedElements = Array.from(container.querySelectorAll('*'));
	flushSync(() => root.render(compiled.client.H, STATES[1]));
	const updated = content(container.innerHTML);
	root.unmount();
	return {
		hydrated,
		updated,
		serverElements,
		hydratedElements,
		recoverable,
		errors: errors.mock.calls,
	};
}

describe.each([false, true])('a @{} function passed to other code (dev: %s)', (dev) => {
	for (const [name, testCase] of Object.entries(CASES)) {
		const id = `inline-callback-code-block-${Object.keys(CASES).indexOf(name)}`;
		let shared: { block: Compiled; returned: Compiled } | undefined;
		const modules = () =>
			(shared ??= {
				block: load(testCase.block, `${id}.tsrx`, dev),
				returned: load(testCase.returned, `${id}-returned.tsrx`, dev),
			});
		const expected = STATES.map((props) => testCase.html(props.xs));

		it(`renders ${name} on the server like its returned-JSX form`, () => {
			const { block, returned } = modules();
			for (const [i, props] of STATES.entries()) {
				const html = serverHtml(block, props);
				expect(content(html)).toBe(expected[i]);
				expect(content(html)).toBe(content(serverHtml(returned, props)));
			}
		});

		it(`mounts and updates ${name} like its returned-JSX form`, () => {
			const { block, returned } = modules();
			const mounted = mount(block);
			expect(mounted.errors).toEqual([]);
			expect(mounted.seen).toEqual(expected);
			expect(mounted.seen).toEqual(mount(returned).seen);
		});

		it(`hydrates ${name} from its server markup`, async () => {
			const result = await hydrate(modules().block);
			expect(result.recoverable).toEqual([]);
			expect(result.errors).toEqual([]);
			expect(result.hydrated).toBe(expected[0]);
			// Hydration adopts every server element instead of rebuilding it.
			expect(result.hydratedElements).toEqual(result.serverElements);
			expect(result.updated).toBe(expected[1]);
		});
	}
});
