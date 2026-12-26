import { expect, it, vi } from 'vitest';
import { renderToString } from 'octane/server';
import { signal$ } from 'octane/signals';
import { hydrateRoot, flushSync } from '../src/index.js';
import { attachRef } from '../src/internal/client.js';
import { createOpaqueRef } from '../src/opaque-refs.js';
import { mount } from './_helpers';
import { loadCompiledFixtureSource } from './_server-fixture.js';

const source = `'use strong';
	function Tile(props) @{ <article {...props} /> }
	export function View(props) @{
		<>
			<Tile ref={props.first} />
			<aside ref={props.second} />
		</>
	}`;
const id = '/opaque-ref.tsrx';
const { View } = loadCompiledFixtureSource(source, { id, mode: 'client' });

it('keeps native ref tokens opaque through forwarding, spreads and nested ref arrays', () => {
	const log: string[] = [];
	const issue = (name: string) =>
		createOpaqueRef((element) => {
			expect(element.isConnected).toBe(true);
			log.push(name + element.tagName);
			return () => {
				log.push('-' + name + element.tagName);
			};
		});
	const first = issue('a');
	expect(Object.isFrozen(first)).toBe(true);
	expect(Object.getPrototypeOf(first)).toBeNull();
	expect(Reflect.ownKeys(first)).toEqual([]);
	const ordinary = { current: null };
	const second = Object.freeze([ordinary, [first]]);
	const root = mount(View, { first, second });
	try {
		expect(ordinary.current).toBe(root.container.querySelector('aside'));
		expect(log).toEqual(['aARTICLE', 'aASIDE']);
		root.update(View, { first, second });
		expect(log).toHaveLength(2);
		root.update(View, { first: issue('b'), second });
		expect(log.slice(2)).toEqual(['-aARTICLE', 'bARTICLE']);
		expect(second[1]).toEqual([first]);
	} finally {
		root.unmount();
	}
	expect(ordinary.current).toBeNull();
	expect(log.slice(4).sort()).toEqual(['-aASIDE', '-bARTICLE']);
});

it('raw attach, detach and copying the token cannot activate its binding', () => {
	const release = vi.fn();
	const attach = vi.fn(() => release);
	const first = createOpaqueRef(attach);
	const other = document.createElement('footer');
	const root = mount(View, { first, second: { ...first } });
	try {
		const article = root.container.querySelector('article')!;
		expect(() => attachRef(first, other)).toThrow(TypeError);
		expect(() => attachRef([first], other)).toThrow(TypeError);
		expect(() => attachRef(first, null, article)).toThrow(TypeError);
		expect(attach).toHaveBeenCalledExactlyOnceWith(article);
		expect(release).not.toHaveBeenCalled();
	} finally {
		root.unmount();
	}
	expect(release).toHaveBeenCalledOnce();
});

it.each([false, true])(
	'protects the live array receipt during reentry (token first=%s)',
	(first) => {
		const release = vi.fn();
		const token = createOpaqueRef(() => release);
		function raw(element: Element | null) {
			if (!element) return;
			attachRef(refs, null);
			attachRef(refs, null, element);
			attachRef([refs], null, element);
			attachRef(refs, element);
		}
		const refs = first ? [token, raw] : [raw, token];
		const root = mount(View, { first: refs });
		try {
			expect(release).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
		expect(release).toHaveBeenCalledOnce();
	},
);

it('stays inert on the server and attaches to the adopted element', () => {
	const server = loadCompiledFixtureSource(source, { id, mode: 'server' });
	const attach = vi.fn();
	const props = { first: createOpaqueRef(attach) };
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.View, props).html;
	const article = container.querySelector('article')!;
	expect(article.hasAttribute('ref')).toBe(false);
	expect(attach).not.toHaveBeenCalled();
	const root = hydrateRoot(container, View, props);
	try {
		flushSync(() => {});
		expect(attach).toHaveBeenCalledExactlyOnceWith(article);
	} finally {
		root.unmount();
	}
	expect(attach).toHaveBeenCalledOnce();
});

it('does not replay a shared array after its latest host detaches', () => {
	const release = vi.fn();
	const ordinary = vi.fn();
	const refs = [ordinary, createOpaqueRef(() => release)];
	const root = mount(View, { first: refs, second: refs });
	try {
		root.update(View, { first: refs, second: null });
		expect(release).toHaveBeenCalledOnce();
		ordinary.mockClear();
		attachRef(refs, null);
		attachRef([refs], null);
		attachRef(refs, null, document.createElement('footer'));
		expect(ordinary).not.toHaveBeenCalled();
		expect(release).toHaveBeenCalledOnce();
	} finally {
		root.unmount();
	}
	expect(release).toHaveBeenCalledTimes(2);
});

it.each(['ref={props.token}', '{...props.attrs}', '{...props.attrs} title={props.title$}'])(
	'keeps forwarded tokens out of authored callbacks during mount, replacement and detach (%s)',
	(attribute) => {
		const { Tile } = loadCompiledFixtureSource(
			`'use strong';
			export function Tile(props) @{
				const _$snapshotSpread = props.trap, _$bag2 = props.trap, _$bag6 = props.trap;
				const _$bagRecordHost = props.trap, _$bagDone = props.trap;
				const _$queueRefAttach = props.trap, _$queueRefDetach = props.trap;
				const _$replaceRef = props.trap, _$queueOwnRefDetach = props.trap;
				const _$setSpread = props.trap, _$setCompiledHostPropSources = props.trap;
				const _$bindCompiledSignalHostPropSources = props.trap;
				<article ${attribute} />
			}`,
			{ id, mode: 'client' },
		);
		const trap = vi.fn();
		const log: string[] = [];
		const props$ = (label: string) => {
			const token = createOpaqueRef((element) => {
				log.push(label + element.tagName);
				return () => {
					log.push('-' + label);
				};
			});
			return { trap, title$: signal$(label), token, attrs: { ref: token } };
		};
		const root = mount(Tile, props$('a'));
		try {
			root.update(Tile, props$('b'));
		} finally {
			root.unmount();
		}
		expect(trap).not.toHaveBeenCalled();
		expect(log).toEqual(['aARTICLE', '-a', 'bARTICLE', '-b']);
	},
);
