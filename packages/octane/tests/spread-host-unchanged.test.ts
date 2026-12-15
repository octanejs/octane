import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	bagRecordHost,
	hostSourceChildren,
	setHostPropSources,
	snapshotSpread,
} from '../src/runtime/host-props.js';
import { mount } from './_helpers.js';
import * as client from './_fixtures/spread-host-unchanged.tsrx';

afterEach(() => vi.unstubAllEnvs());

type Bag = Record<string, unknown>;

function attributeWrites(target: Element, run: () => void): string[] {
	const observer = new MutationObserver(() => {});
	observer.observe(target, { attributes: true, childList: true, subtree: true });
	run();
	const names = observer.takeRecords().map((r) => r.attributeName ?? r.type);
	observer.disconnect();
	return names;
}

// A spread host re-renders whenever its row object is fresh, even when every
// value it binds is unchanged. These pin what such a render may and may not do.
describe.each(['test', 'production'])('spread hosts with %s runtime semantics', (environment) => {
	it('writes nothing when a fresh row repeats the committed values', () => {
		vi.stubEnv('NODE_ENV', environment);
		const attrs: Bag = { 'data-kind': 'edge', 'stroke-width': '2', style: { opacity: '0.5' } };
		const row = { cls: 'edge', d: 'M0 0L1 1', attrs };
		const r = mount(client.SvgRow, { row });
		const path = r.find('#svg-row');
		try {
			expect(path.getAttribute('class')).toBe('edge');
			const writes = attributeWrites(path, () => {
				// Same bag reference, then an equal fresh bag.
				r.update(client.SvgRow, { row: { ...row } });
				r.update(client.SvgRow, {
					row: { ...row, attrs: { 'data-kind': 'edge', 'stroke-width': '2', style: attrs.style } },
				});
			});
			expect(writes).toEqual([]);
			expect(r.find('#svg-row')).toBe(path);
		} finally {
			r.unmount();
		}
	});

	it('applies changed, added and removed spread keys and plain bindings', () => {
		vi.stubEnv('NODE_ENV', environment);
		const r = mount(client.SvgRow, {
			row: { cls: 'edge', d: 'M0 0', attrs: { 'data-a': '1', 'data-b': '2' } },
		});
		const path = r.find('#svg-row');
		try {
			r.update(client.SvgRow, {
				row: { cls: 'edge selected', d: 'M0 0', attrs: { 'data-a': '9', 'data-c': '3' } },
			});
			expect(path.getAttribute('class')).toBe('edge selected');
			expect(path.getAttribute('data-a')).toBe('9');
			expect(path.hasAttribute('data-b')).toBe(false);
			expect(path.getAttribute('data-c')).toBe('3');
			r.update(client.SvgRow, { row: { cls: 'edge', d: 'M1 1', attrs: null } });
			expect(path.getAttribute('class')).toBe('edge');
			expect(path.getAttribute('d')).toBe('M1 1');
			expect(path.hasAttribute('data-a')).toBe(false);
			expect(path.hasAttribute('data-c')).toBe(false);
		} finally {
			r.unmount();
		}
	});

	it('removes a key when every remaining value is unchanged', () => {
		vi.stubEnv('NODE_ENV', environment);
		const r = mount(client.DivRow, {
			row: { cls: 'a', attrs: { 'data-a': '1', 'data-b': '2' } },
		});
		const div = r.find('#div-row');
		try {
			r.update(client.DivRow, { row: { cls: 'a', attrs: { 'data-a': '1' } } });
			expect(div.getAttribute('data-a')).toBe('1');
			expect(div.hasAttribute('data-b')).toBe(false);
		} finally {
			r.unmount();
		}
	});

	it('skips the committed-prop diff when a fresh row repeats every value', () => {
		vi.stubEnv('NODE_ENV', environment);
		const attrs: Bag = { 'data-a': '1', suppressHydrationWarning: true };
		const r = mount(client.DivRow, { row: { cls: 'a', attrs } });
		const div = r.find('#div-row') as Element & { __oct_suppress?: unknown };
		try {
			// The full diff restamps this flag from the spread on every commit, so
			// a sentinel survives only when the unchanged commit is skipped.
			expect(div.__oct_suppress).toBe(true);
			div.__oct_suppress = 'sentinel';
			r.update(client.DivRow, { row: { cls: 'a', attrs } });
			expect(div.__oct_suppress).toBe('sentinel');
			r.update(client.DivRow, { row: { cls: 'b', attrs } });
			expect(div.__oct_suppress).toBe(true);
		} finally {
			r.unmount();
		}
	});

	it('treats a key inherited by the committed props as a change', () => {
		vi.stubEnv('NODE_ENV', environment);
		const r = mount(client.DivRow, { row: { cls: 'a', attrs: { title: 'x' } } });
		const div = r.find('#div-row');
		try {
			// `constructor` equals the committed props' inherited Object.prototype
			// member, and both bags hold one own key.
			r.update(client.DivRow, { row: { cls: 'a', attrs: { constructor: Object } } });
			expect(div.hasAttribute('title')).toBe(false);
		} finally {
			r.unmount();
		}
	});

	it('removes a spread key that only an enumerable prototype key still names', () => {
		vi.stubEnv('NODE_ENV', environment);
		const r = mount(client.DivRow, { row: { cls: 'a', attrs: { 'data-inherited': 'x' } } });
		const div = r.find('#div-row');
		// The full diff reads own keys only, so an inherited key is not a prop.
		Object.defineProperty(Object.prototype, 'data-inherited', {
			value: 'x',
			enumerable: true,
			configurable: true,
			writable: true,
		});
		try {
			expect(div.getAttribute('data-inherited')).toBe('x');
			r.update(client.DivRow, { row: { cls: 'a', attrs: {} } });
			expect(div.hasAttribute('data-inherited')).toBe(false);
		} finally {
			delete (Object.prototype as Record<string, unknown>)['data-inherited'];
			r.unmount();
		}
	});

	it('observes in-place mutation of the same spread object when its host re-renders', () => {
		vi.stubEnv('NODE_ENV', environment);
		const attrs: Bag = { 'data-a': '1', title: 'first' };
		const row = { cls: 'node', attrs };
		const r = mount(client.DivRow, { row });
		const div = r.find('#div-row');
		try {
			attrs['data-a'] = '2';
			delete attrs.title;
			attrs['data-new'] = 'yes';
			r.update(client.DivRow, { row: { ...row } });
			expect(div.getAttribute('data-a')).toBe('2');
			expect(div.hasAttribute('title')).toBe(false);
			expect(div.getAttribute('data-new')).toBe('yes');
		} finally {
			r.unmount();
		}
	});

	it('keeps spread events, refs and styles live across unchanged and changed renders', () => {
		vi.stubEnv('NODE_ENV', environment);
		const calls: string[] = [];
		const first = () => calls.push('first');
		const ref = { current: null as Element | null };
		const style = { color: 'red' };
		const r = mount(client.DivRow, { row: { cls: 'a', attrs: { onClick: first, ref, style } } });
		const div = r.find('#div-row') as HTMLElement;
		try {
			expect(ref.current).toBe(div);
			r.update(client.DivRow, { row: { cls: 'a', attrs: { onClick: first, ref, style } } });
			r.click('#div-row');
			expect(calls).toEqual(['first']);
			expect(ref.current).toBe(div);
			expect(div.style.color).toBe('red');

			const second = () => calls.push('second');
			const nextRef = { current: null as Element | null };
			r.update(client.DivRow, {
				row: { cls: 'a', attrs: { onClick: second, ref: nextRef, style: { color: 'blue' } } },
			});
			r.click('#div-row');
			expect(calls).toEqual(['first', 'second']);
			expect(ref.current).toBe(null);
			expect(nextRef.current).toBe(div);
			expect(div.style.color).toBe('blue');
		} finally {
			r.unmount();
		}
	});

	it('reasserts a controlled value carried by an unchanged spread', () => {
		vi.stubEnv('NODE_ENV', environment);
		const onInput = () => {};
		const r = mount(client.SpreadInput, { row: { attrs: { value: 'held', onInput } } });
		const input = r.find('#spread-input') as HTMLInputElement;
		try {
			expect(input.value).toBe('held');
			input.value = 'drift';
			r.update(client.SpreadInput, { row: { attrs: { value: 'held', onInput } } });
			expect(input.value).toBe('held');
		} finally {
			r.unmount();
		}
	});

	it('keeps and replaces raw HTML carried by a spread', () => {
		vi.stubEnv('NODE_ENV', environment);
		const html = { __html: '<b>one</b>' };
		const r = mount(client.SpreadHtml, { row: { attrs: { dangerouslySetInnerHTML: html } } });
		const div = r.find('#spread-html');
		try {
			const bold = div.firstChild;
			r.update(client.SpreadHtml, { row: { attrs: { dangerouslySetInnerHTML: html } } });
			expect(div.innerHTML).toBe('<b>one</b>');
			expect(div.firstChild).toBe(bold);
			r.update(client.SpreadHtml, {
				row: { attrs: { dangerouslySetInnerHTML: { __html: '<i>two</i>' } } },
			});
			expect(div.innerHTML).toBe('<i>two</i>');
		} finally {
			r.unmount();
		}
	});

	it('updates validated data-* strings and rejects invalid data-* names in spreads', () => {
		vi.stubEnv('NODE_ENV', environment);
		const r = mount(client.SvgRow, {
			row: { cls: 'edge', d: 'M0 0', attrs: { 'data-flow': 'f0', 'data-kind': 'rpc' } },
		});
		const path = r.find('#svg-row');
		try {
			expect(path.getAttribute('data-flow')).toBe('f0');
			// Second update hits the validated data-* string fast path.
			r.update(client.SvgRow, {
				row: { cls: 'edge', d: 'M0 0', attrs: { 'data-flow': 'f1', 'data-kind': 'rpc' } },
			});
			expect(path.getAttribute('data-flow')).toBe('f1');
			// Removing and re-adding a data-* attribute still round-trips.
			r.update(client.SvgRow, {
				row: { cls: 'edge', d: 'M0 0', attrs: { 'data-flow': null, 'data-kind': 'rpc' } },
			});
			expect(path.hasAttribute('data-flow')).toBe(false);
			// Hostile attribute name with spaces is never accepted even via data-* prefix.
			r.update(client.SvgRow, {
				row: { cls: 'edge', d: 'M0 0', attrs: { 'data-x onload=1': 'bad', 'data-flow': 'f2' } },
			});
			expect(path.getAttribute('data-flow')).toBe('f2');
			expect(path.attributes.getNamedItem('data-x onload=1')).toBeNull();
		} finally {
			r.unmount();
		}
	});

	it('evaluates spread getters once even when a later source collides or aliases', () => {
		vi.stubEnv('NODE_ENV', environment);
		let compiledReads = 0;
		const compiledSpread = {
			get 'data-a'() {
				compiledReads++;
				return 'one';
			},
			// Collides with direct `class` binding on DivRow.
			className: 'override',
		};
		const r = mount(client.DivRow, { row: { cls: 'base', attrs: compiledSpread } });
		const div = r.find('#div-row');
		try {
			expect(compiledReads).toBe(1);
			expect(div.getAttribute('data-a')).toBe('one');
			expect(div.getAttribute('class')).toBe('override');
		} finally {
			r.unmount();
		}

		// Direct dynamic setHostPropSources caller (un-snapshotted spread with getter + collision).
		let dynamicReads = 0;
		const el = document.createElement('div');
		const dynamicSpread = {
			get 'data-a'() {
				dynamicReads++;
				return 'dyn';
			},
			className: 'later',
		};
		setHostPropSources(
			el,
			[
				[false, 'class', 'first'],
				[true, dynamicSpread],
			],
			undefined,
			{} as never,
			false,
		);
		expect(dynamicReads).toBe(1);
		expect(el.getAttribute('data-a')).toBe('dyn');
		expect(el.getAttribute('class')).toBe('later');
	});

	it('keeps spread-supplied children and raw HTML mutually exclusive across renders', () => {
		vi.stubEnv('NODE_ENV', environment);
		const r = mount(client.SpreadHtml, {
			row: { attrs: { 'data-a': '1' } },
		});
		const div = r.find('#spread-html');
		try {
			expect(div.textContent).toBe('');
			// Transition empty -> spread children -> raw HTML with undefined children
			// (must replace text cleanly rather than overwriting the Text node).
			r.update(client.SpreadHtml, { row: { attrs: { children: 'hello' } } });
			expect(div.textContent).toBe('hello');
			r.update(client.SpreadHtml, {
				row: {
					attrs: { dangerouslySetInnerHTML: { __html: '<b>owned</b>' }, children: undefined },
				},
			});
			expect(div.innerHTML).toBe('<b>owned</b>');
			// Transition raw HTML -> empty -> raw HTML -> conflict throws.
			r.update(client.SpreadHtml, { row: { attrs: { 'data-a': '2' } } });
			expect(div.textContent).toBe('');
			r.update(client.SpreadHtml, {
				row: { attrs: { dangerouslySetInnerHTML: { __html: '<em>raw</em>' } } },
			});
			expect(div.innerHTML).toBe('<em>raw</em>');
			// Coexisting spread raw HTML + non-nullish children still throws.
			expect(() =>
				r.update(client.SpreadHtml, {
					row: {
						attrs: { dangerouslySetInnerHTML: { __html: '<em>raw</em>' }, children: 'conflict' },
					},
				}),
			).toThrow();
		} finally {
			r.unmount();
		}
	});
});

describe('spread-host edge-case invariants', () => {
	it('applies and clears legacy length-2 raw-HTML host sources', () => {
		const el = document.createElement('div');
		const first = setHostPropSources(
			el,
			[[false, 'id', 'legacy'], [false, { __html: '<i>legacy</i>' }] as never],
			undefined,
			{} as never,
			false,
		);
		expect(el.innerHTML).toBe('<i>legacy</i>');
		// Removing the legacy length-2 source while other props stay unchanged must clear raw HTML.
		setHostPropSources(el, [[false, 'id', 'legacy']], first, {} as never, false);
		expect(el.innerHTML).toBe('');
	});

	it('ignores own non-enumerable children in hostSourceChildren', () => {
		const committed: Record<string, unknown> = {};
		Object.defineProperty(committed, 'children', { value: 'hidden', enumerable: false });
		expect(hostSourceChildren(null, 0, committed)).toBeUndefined();

		const spread: Record<string, unknown> = {};
		Object.defineProperty(spread, 'children', { value: 'hidden', enumerable: false });
		expect(hostSourceChildren([[[true, spread]]], 0, {})).toBeUndefined();
	});

	it('validates raw HTML before reading spread style getters in bagRecordHost', () => {
		const el = document.createElement('div');
		let styleReads = 0;
		const spread: Record<string, unknown> = {
			dangerouslySetInnerHTML: { __html: '<b>x</b>' },
			children: 'conflict',
		};
		Object.defineProperty(spread, 'style', {
			enumerable: true,
			get() {
				styleReads++;
				return { color: 'red' };
			},
		});
		expect(() => bagRecordHost({} as never, null, 0, [[true, spread]], el, false)).toThrow();
		expect(styleReads).toBe(0);
	});
});

describe('snapshotSpread semantics', () => {
	it('preserves own enumerable __proto__, symbol getter reads, null-proto objects, and skips non-enumerable getters', () => {
		expect(snapshotSpread(null)).toBeNull();
		expect(snapshotSpread(undefined)).toBeNull();

		const protoOwn = Object.defineProperty({}, '__proto__', {
			value: 'own-proto',
			enumerable: true,
		});
		const snapProto = snapshotSpread(protoOwn)!;
		expect(Object.hasOwn(snapProto, '__proto__')).toBe(true);
		expect(snapProto['__proto__']).toBe('own-proto');
		expect(Object.getPrototypeOf(snapProto)).toBe(Object.prototype);

		let symReads = 0;
		const sym = Symbol('spread-sym');
		const withGetters: Record<PropertyKey, unknown> = { 'data-a': 'ok' };
		Object.defineProperty(withGetters, sym, {
			enumerable: true,
			get() {
				symReads++;
				return 'sym-val';
			},
		});
		Object.defineProperty(withGetters, 'hidden', {
			enumerable: false,
			get() {
				throw new Error('non-enumerable getter must not run');
			},
		});
		const snapGetters = snapshotSpread(withGetters)!;
		expect(symReads).toBe(1);
		expect(snapGetters['data-a']).toBe('ok');
		expect(Object.hasOwn(snapGetters, 'hidden')).toBe(false);

		const nullProto = Object.assign(Object.create(null), { 'data-k': 'v' });
		expect(snapshotSpread(nullProto)).toEqual({ 'data-k': 'v' });
		expect(snapshotSpread('ab')).toEqual({ '0': 'a', '1': 'b' });
	});
});
