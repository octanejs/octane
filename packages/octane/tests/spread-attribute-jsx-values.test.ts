import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { renderToString } from 'octane/server';
import * as SignalsClientRuntime from 'octane/signals/client';
import { setHostPropSources } from '../src/runtime/host-props.js';
import { mount, type MountResult } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

// JSX anywhere inside a spread attribute is an ordinary element value, exactly
// as it is in a named attribute: `{...{ render: (n) => <Label n={n} /> }}` must
// reach the component as the same render prop `render={(n) => <Label n={n} />}`
// would. `compiler/spread-attribute-jsx-values.test.ts` checks that bundlers
// can parse the compiled module.

const FILE = 'spread-attribute-jsx-values.tsrx';
const source = readFileSync(`packages/octane/tests/_fixtures/${FILE}`, 'utf8');
const dev = process.env.OCTANE_TEST_COMPILE_MODE !== 'prod';
const load = (mode: 'client' | 'server') =>
	loadCompiledFixtureSource(source, { id: FILE, mode, compileOptions: { dev, hmr: false } });

describe(`JSX values in spread attributes (${dev ? 'dev' : 'prod'})`, () => {
	let mounted: MountResult | null = null;
	afterEach(() => {
		mounted?.unmount();
		mounted = null;
	});

	it('renders the element a component spread passes as a render prop', () => {
		mounted = mount(load('client').ComponentSpread);
		expect(mounted.find('div > b').textContent).toBe('1');
		expect(renderToString(load('server').ComponentSpread).html).toContain('<b>1</b>');
	});

	it('renders the element a conditional spread object passes only while it applies', () => {
		const client = load('client');
		mounted = mount(client.ConditionalSpread, { cond: true });
		expect(mounted.find('div > b').textContent).toBe('1');
		mounted.update(client.ConditionalSpread, { cond: false });
		expect(mounted.find('div').innerHTML).toBe('');
		const server = load('server');
		expect(renderToString(server.ConditionalSpread, { cond: true }).html).toContain('<b>1</b>');
		expect(renderToString(server.ConditionalSpread, { cond: false }).html).not.toContain('<b>');
	});

	it('renders the element a handler from a host spread builds', () => {
		mounted = mount(load('client').HostSpread);
		expect(mounted.container.querySelector('b')).toBeNull();
		mounted.click('button');
		expect(mounted.find('b').textContent).toBe('2');
	});

	it('preserves spread alias precedence, data-* coercion, URL sanitization, style updates, and plain-to-signal transitions', () => {
		const mod = loadCompiledFixtureSource(
			`
			import { Activity } from 'octane';
			import { useSignal$ } from 'octane/signals/client';
			export function SpreadEdgeHost(props) @{
				<div class={props.cls} style={props.style} {...props.extra} />
			}
			export function ActivityPlainSpread(props) @{
				<Activity mode={props.mode}>
					<div id="act-target" {...props.extra} />
				</Activity>
			}
			export function SpreadUrlHosts(props) @{
				<div>
					<a {...props.linkProps}>link</a>
					<object {...props.objProps} />
					<div id="non-obj" {...props.objProps} />
				</div>
			}
			export function PlainToSignalSpread(props) @{
				const sig$ = useSignal$('sig-initial');
				if (props.expose) props.expose(sig$);
				<div id="target" {...(props.useSig ? { 'data-v': sig$, title: 'from-sig' } : { 'data-v': 'plain', 'data-old': 'yes' })} />
			}
			export function MixedHtmlAndSvg() @{
				<section>
					<p class="html-node">hello</p>
					<svg width="10" height="10"><circle cx="5" cy="5" r="4" /></svg>
					<span class="after-svg">world</span>
				</section>
			}
		`,
			{
				id: 'spread-fast-path-edges.tsrx',
				mode: 'client',
				compileOptions: { dev, hmr: false },
				runtimeModules: { 'octane/signals/client': SignalsClientRuntime },
			},
		);

		// 1. Alias collision (class vs className), HTML case-insensitive collision (TABINDEX vs tabIndex),
		// own __proto__ key, data-* string/boolean/null, and style identity/!important updates.
		const refCalls: unknown[] = [];
		const protoExtra: Record<string, unknown> = {
			className: 'from-spread',
			TABINDEX: '1',
			tabIndex: 2,
			'data-str': 'ok',
			'data-bool': false,
			'data-drop': null,
			ref: (el: unknown) => {
				refCalls.push(el);
			},
		};
		Object.defineProperty(protoExtra, '__proto__', {
			value: 'own-proto',
			enumerable: true,
			configurable: true,
			writable: true,
		});
		const stableStyle = { color: 'red !important', opacity: 0.5 };
		mounted = mount(mod.SpreadEdgeHost, {
			cls: 'from-direct',
			style: stableStyle,
			extra: protoExtra,
		});
		const div = mounted.find('div') as HTMLDivElement;
		expect(refCalls).toEqual([div]);
		expect(div.className).toBe('from-spread');
		expect(div.getAttribute('tabindex')).toBe('2');
		expect(div.getAttribute('data-str')).toBe('ok');
		expect(div.getAttribute('data-bool')).toBe('false');
		expect(div.hasAttribute('data-drop')).toBe(false);
		expect(div.style.getPropertyPriority('color')).toBe('important');
		expect(div.style.opacity).toBe('0.5');

		// Same style reference keeps style intact; new style updates cleanly.
		mounted.update(mod.SpreadEdgeHost, {
			cls: 'from-direct',
			style: stableStyle,
			extra: { 'data-str': 'updated' },
		});
		expect(refCalls).toEqual([div, null]);
		expect(div.className).toBe('from-direct');
		expect(div.getAttribute('data-str')).toBe('updated');
		expect(div.style.opacity).toBe('0.5');
		mounted.update(mod.SpreadEdgeHost, {
			cls: 'from-direct',
			style: { opacity: 0.9 },
			extra: { 'data-str': 'updated', ref: (el: unknown) => refCalls.push(el) },
		});
		expect(div.style.opacity).toBe('0.9');
		expect(div.style.color).toBe('');
		expect(refCalls).toEqual([div, null, div]);
		mounted.unmount();
		expect(refCalls).toEqual([div, null, div, null]);

		// 2. Mixed-case URL sanitization: HREF on <a> and DATA on <object> blocked; DATA on <div> untouched.
		mounted = mount(mod.SpreadUrlHosts, {
			linkProps: { HREF: 'javascript:alert(1)' },
			objProps: { DATA: 'javascript:alert(2)' },
		});
		expect(mounted.find('a').getAttribute('href')).toContain('React has blocked');
		expect(mounted.find('object').getAttribute('data')).toContain('React has blocked');
		expect(mounted.find('#non-obj').getAttribute('data')).toBe('javascript:alert(2)');
		mounted.unmount();

		// 3. Plain spread host transitioning to a SignalHandle drops prior plain props and subscribes live.
		let captured: any = null;
		mounted = mount(mod.PlainToSignalSpread, {
			useSig: false,
			expose: (s: any) => {
				captured = s;
			},
		});
		const target = mounted.find('#target');
		expect(target.getAttribute('data-v')).toBe('plain');
		expect(target.getAttribute('data-old')).toBe('yes');
		mounted.update(mod.PlainToSignalSpread, { useSig: true, expose: () => {} });
		expect(target.getAttribute('data-v')).toBe('sig-initial');
		expect(target.getAttribute('title')).toBe('from-sig');
		expect(target.hasAttribute('data-old')).toBe(false);
		captured.set('sig-updated');
		expect(target.getAttribute('data-v')).toBe('sig-updated');
		mounted.unmount();

		// 4. Shared <template> parsing preserves HTML and SVG namespaces across consecutive parses.
		mounted = mount(mod.MixedHtmlAndSvg);
		expect(mounted.find('.html-node').namespaceURI).toBe('http://www.w3.org/1999/xhtml');
		expect(mounted.find('circle').namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(mounted.find('.after-svg').textContent).toBe('world');
		mounted.unmount();

		// 5. Activity hide/reveal detaches and re-attaches spread refs stored on PlainSignalHostPropSources.
		const actRefs: unknown[] = [];
		const actRef = (el: unknown) => actRefs.push(el);
		mounted = mount(mod.ActivityPlainSpread, { mode: 'visible', extra: { ref: actRef } });
		const actDiv = mounted.find('#act-target');
		expect(actRefs).toEqual([actDiv]);
		mounted.update(mod.ActivityPlainSpread, { mode: 'hidden', extra: { ref: actRef } });
		expect(actRefs).toEqual([actDiv, null]);
		mounted.update(mod.ActivityPlainSpread, { mode: 'visible', extra: { ref: actRef } });
		expect(actRefs).toEqual([actDiv, null, actDiv]);
		mounted.unmount();
		expect(actRefs).toEqual([actDiv, null, actDiv, null]);

		// 6. Spread getters only execute once even when a later key triggers fallback to resolveHostPropSources.
		let getterReads = 0;
		const liveSpread = {
			get 'data-count'() {
				getterReads++;
				return 'once';
			},
			className: 'winner',
		};
		const rawEl = document.createElement('div');
		setHostPropSources(
			rawEl,
			[
				[false, 'class', 'first'],
				[true, liveSpread],
			],
			undefined,
			{} as any,
		);
		expect(getterReads).toBe(1);
		expect(rawEl.getAttribute('data-count')).toBe('once');
		expect(rawEl.className).toBe('winner');
	});
});
