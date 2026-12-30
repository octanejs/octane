import { describe, it, expect } from 'vitest';
import { attachRef } from '../src/internal/client.js';
import { mount } from './_helpers';
import { loadCompiledFixtureSource } from './_server-fixture';
import {
	ActivityIdentityRef,
	IdentityRef,
	MeasuredButton,
	RefWrites,
} from './_fixtures/ref-identity.tsrx';

describe.each([false, true])('compiled callback refs (strong=%s)', (strong) => {
	function compileApp(source: string) {
		return loadCompiledFixtureSource(source, {
			id: '/src/CallbackRef.tsrx',
			mode: 'client',
			compileOptions: { strong, dev: process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod' },
		});
	}

	// `useCallback` calls the hook inside the ref attribute itself.
	const refForms = ['inline', 'named', 'useCallback'];
	it.each(refForms)('keeps the %s ref attached until a capture changes', (form) => {
		const callback = `node => {
			if (!node) return;
			props.record('attach', props.version);
			return () => props.record('cleanup', props.version);
		}`;
		const ref = form === 'named' ? 'observe' : callback;
		const { App } = compileApp(
			`import { useCallback } from 'octane';
			export function App(props) @{
				${form === 'named' ? `const observe = ${callback};` : ''}
				<div title={props.title} ref={${form === 'useCallback' ? `useCallback(${ref})` : ref}} />
			}`,
		);
		const log: string[] = [];
		const record = (action: string, version: number) => log.push(action + version);
		const root = mount(App, { record, version: 1, title: 'first' });
		try {
			const host = root.find('div');
			root.update(App, { record, version: 1, title: 'second' });
			expect(root.find('div')).toBe(host);
			expect(host.getAttribute('title')).toBe('second');
			expect(log).toEqual(['attach1']);

			root.update(App, { record, version: 2, title: 'second' });
			expect(root.find('div')).toBe(host);
			expect(log).toEqual(['attach1', 'cleanup1', 'attach2']);
		} finally {
			root.unmount();
		}
		expect(log).toEqual(['attach1', 'cleanup1', 'attach2', 'cleanup2']);
	});

	it.each([
		[
			'inline',
			'<div title={Object.assign(box, { value: version }).value} ref={node => { if (node) record(box.value) }} />',
		],
		[
			'inline with a stable receiver',
			`const report = useCallback(value => record(value), [record]);
			<div title={Object.assign(report, { value: version }).value}
				ref={node => { if (node) report(report.value) }} />`,
		],
		[
			'named with a stable receiver',
			`const report = useCallback(value => record(value), [record]);
			const observe = node => { if (node) report(report.value) };
			Object.assign(report, { value: version });
			<div title={version} ref={observe} />`,
		],
		[
			'inline with parameter defaults',
			`<div title={Object.assign(box, { value: version }).value}
				ref={(node, value = box.value, report = record) => { if (node) report(value) }} />`,
		],
		[
			'named',
			`const observe = node => { if (node) record(box.value) };
			Object.assign(box, { value: version });
			<div title={version} ref={observe} />`,
		],
	])('observes render-time mutations in the %s ref', (_, render) => {
		const { App } = compileApp(
			`import { useCallback } from 'octane';
			export function App({ version, record }) @{
				const box = { value: 0 };
				${render}
			}`,
		);
		const seen: number[] = [];
		const record = (value: number) => seen.push(value);
		const root = mount(App, { version: 1, record });
		try {
			root.update(App, { version: 2, record });
			expect(seen).toEqual([1, 2]);
		} finally {
			root.unmount();
		}
	});

	it.each([
		['inline', '<div title={title.toUpperCase()} ref={node => { if (node) record(node) }} />'],
		[
			'named',
			`const observe = node => { if (node) record(node) };
			useEffect(() => {}, []);
			<div title={title} ref={observe} />`,
		],
	])('keeps the %s ref attached across unrelated calls', (_, render) => {
		const { App } = compileApp(
			`import { useEffect } from 'octane';
			export function App({ title, record }) @{
				${render}
			}`,
		);
		const seen: Element[] = [];
		const record = (node: Element) => seen.push(node);
		const root = mount(App, { title: 'A', record });
		try {
			root.update(App, { title: 'B', record });
			expect(root.find('div').getAttribute('title')).toBe('B');
			expect(seen).toEqual([root.find('div')]);
		} finally {
			root.unmount();
		}
	});

	it('observes a changed field on the same nested object', () => {
		const { App } = compileApp(
			`export function App({ item, record, title }) @{
				<div title={title} ref={node => { if (node) record(item.meta.id) }} />
			}`,
		);
		const meta = { id: 1 };
		const seen: number[] = [];
		const record = (value: number) => seen.push(value);
		const root = mount(App, { item: { meta }, record, title: 'A' });
		try {
			meta.id = 2;
			root.update(App, { item: { meta }, record, title: 'B' });
			expect(seen).toEqual([1, 2]);
		} finally {
			root.unmount();
		}
	});
});

it('leaves getter reads in the returned JSX ref callback', () => {
	const calls: (Element | null)[] = [];
	let reads = 0;
	const sink = {
		get watch() {
			reads++;
			return (node: Element | null) => {
				calls.push(node);
			};
		},
	};
	const root = mount(MeasuredButton, { sink });
	const button = root.find('button');
	try {
		root.click('button');
		expect(button.textContent).toBe('1');
		expect(reads).toBe(1);
		expect(calls).toEqual([button]);
	} finally {
		root.unmount();
	}
	expect(calls).toEqual([button, null]);
});

it('keeps ref writes in the render that reads them', () => {
	const seen: (Element | null)[] = [];
	const report = (node: Element | null) => {
		seen.push(node);
	};
	const first = { count: 0 };
	const second = { count: 0 };
	const root = mount(RefWrites, { sink: first, report });
	try {
		const button = root.find('button');
		root.update(RefWrites, { sink: first, report: (node: Element | null) => report(node) });
		root.update(RefWrites, { sink: second, report });
		expect(seen).toEqual([button, button, button]);
		expect(first.count).toBe(1);
		expect(second.count).toBe(1);
	} finally {
		root.unmount();
	}
});

describe('callback ref identity change (React 19 detach-before-attach)', () => {
	it('swapping the callback runs the old cleanup-return before attaching the new', () => {
		const log: string[] = [];
		const a = (el: any) => {
			log.push(el ? 'A:attach' : 'A:null');
			return () => log.push('A:cleanup');
		};
		const b = (el: any) => {
			log.push(el ? 'B:attach' : 'B:null');
			return () => log.push('B:cleanup');
		};

		const r = mount(IdentityRef, { pick: a });
		expect(log).toEqual(['A:attach']);

		r.update(IdentityRef, { pick: b });
		expect(log).toEqual(['A:attach', 'A:cleanup', 'B:attach']);

		r.unmount();
		expect(log).toEqual(['A:attach', 'A:cleanup', 'B:attach', 'B:cleanup']);
	});

	it('a legacy callback (no cleanup) gets null when its identity changes', () => {
		const log: string[] = [];
		const a = (el: any) => log.push(el ? 'A:attach' : 'A:null');
		const b = (el: any) => log.push(el ? 'B:attach' : 'B:null');

		const r = mount(IdentityRef, { pick: a });
		r.update(IdentityRef, { pick: b });
		expect(log).toEqual(['A:attach', 'A:null', 'B:attach']);
		r.unmount();
		expect(log).toEqual(['A:attach', 'A:null', 'B:attach', 'B:null']);
	});

	it('replacing a callback ref with null detaches it (runs cleanup), once', () => {
		const log: string[] = [];
		const a = (el: any) => {
			log.push(el ? 'A:attach' : 'A:null');
			return () => log.push('A:cleanup');
		};

		const r = mount(IdentityRef, { pick: a });
		expect(log).toEqual(['A:attach']);

		r.update(IdentityRef, { pick: null });
		expect(log).toEqual(['A:attach', 'A:cleanup']);

		// No double-detach on unmount — it was already detached.
		r.unmount();
		expect(log).toEqual(['A:attach', 'A:cleanup']);
	});

	it('a stable callback ref is not re-invoked across renders', () => {
		const log: string[] = [];
		const a = (el: any) => {
			log.push(el ? 'A:attach' : 'A:null');
			return () => log.push('A:cleanup');
		};
		const r = mount(IdentityRef, { pick: a });
		r.update(IdentityRef, { pick: a }); // same identity
		r.update(IdentityRef, { pick: a });
		expect(log).toEqual(['A:attach']); // not re-fired
		r.unmount();
		expect(log).toEqual(['A:attach', 'A:cleanup']);
	});

	it('preserves array/object refs when their callbacks are replaced, removed, and restored', () => {
		const log: string[] = [];
		const firstObject: { current: Element | null } = { current: null };
		const secondObject: { current: Element | null } = { current: null };
		const first = (element: Element | null) => {
			if (element !== null) log.push('first:attach');
			return () => log.push('first:cleanup');
		};
		const second = (element: Element | null) => {
			if (element !== null) log.push('second:attach');
			return () => log.push('second:cleanup');
		};
		const firstRefs = [firstObject, first];
		const secondRefs = [secondObject, second];
		const root = mount(IdentityRef, { pick: firstRefs });
		const host = root.find('#host');

		expect(firstObject.current).toBe(host);
		expect(log).toEqual(['first:attach']);
		root.update(IdentityRef, { pick: firstRefs });
		expect(log).toEqual(['first:attach']);

		root.update(IdentityRef, { pick: secondRefs });
		expect(firstObject.current).toBeNull();
		expect(secondObject.current).toBe(host);
		expect(log).toEqual(['first:attach', 'first:cleanup', 'second:attach']);

		root.update(IdentityRef, { pick: null });
		expect(secondObject.current).toBeNull();
		expect(log).toEqual(['first:attach', 'first:cleanup', 'second:attach', 'second:cleanup']);

		root.update(IdentityRef, { pick: firstRefs });
		expect(firstObject.current).toBe(host);
		expect(log.at(-1)).toBe('first:attach');
		root.unmount();
		expect(firstObject.current).toBeNull();
		expect(log.at(-1)).toBe('first:cleanup');
	});

	it('cleans up every occurrence of a callback in a nested array ref', () => {
		const log: string[] = [];
		let calls = 0;
		const callback = (element: Element | null) => {
			if (element === null) {
				log.push('null');
				return;
			}
			const call = ++calls;
			log.push(`attach ${call}`);
			if (call !== 2) return () => log.push(`cleanup ${call}`);
		};
		const root = mount(IdentityRef, { pick: [callback, [callback, callback]] });

		root.update(IdentityRef, { pick: null });
		expect(log).toEqual(['attach 1', 'attach 2', 'attach 3', 'cleanup 1', 'null', 'cleanup 3']);
		root.unmount();
		expect(log).toHaveLength(6);
	});

	it('reconnects each duplicate array ref occurrence after Activity reveals', () => {
		const log: string[] = [];
		let calls = 0;
		const callback = (element: Element | null) => {
			if (element === null) {
				log.push('null');
				return;
			}
			const call = ++calls;
			log.push(`attach ${call}`);
			return () => log.push(`cleanup ${call}`);
		};
		const pick = [callback, callback];
		const root = mount(ActivityIdentityRef, { mode: 'visible', pick });
		const host = root.find('#host');

		root.update(ActivityIdentityRef, { mode: 'hidden', pick });
		expect(log).toEqual(['attach 1', 'attach 2', 'cleanup 1', 'cleanup 2']);
		root.update(ActivityIdentityRef, { mode: 'visible', pick });
		expect(root.find('#host')).toBe(host);
		root.unmount();
		expect(log.slice(4)).toEqual(['attach 3', 'attach 4', 'cleanup 3', 'cleanup 4']);
	});

	it('cleans up the leaves originally attached even if the array changes', () => {
		const log: string[] = [];
		const refs = [() => () => log.push('original cleanup')];
		const root = mount(IdentityRef, { pick: refs });
		refs[0] = () => {
			log.push('replacement called');
			return () => {};
		};
		root.unmount();
		expect(log).toEqual(['original cleanup']);
	});

	it('finishes the active array callback when it detaches its own ref', () => {
		const log: string[] = [];
		const element = document.createElement('div');
		const refs = [
			() => {
				log.push('first attach');
				attachRef(refs, null, element);
				return () => log.push('first cleanup');
			},
			() => log.push('second called'),
		];

		attachRef(refs, element);
		expect(log).toEqual(['first attach', 'first cleanup']);
	});

	it('uses the most recent array attachment for a targetless detach', () => {
		const cleanups: Element[] = [];
		const callback = (element: Element | null) => {
			expect(element).not.toBeNull();
			return () => cleanups.push(element!);
		};
		const refs = [callback, callback];
		const a = document.createElement('div');
		const b = document.createElement('div');
		attachRef(refs, a);
		attachRef(refs, b);

		attachRef(refs, null);
		expect(cleanups).toEqual([b, b]);
		attachRef(refs, null, a);
		expect(cleanups).toEqual([b, b, a, a]);
	});
});
