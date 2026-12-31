import { afterEach, describe, expect, it } from 'vitest';
import { createRoot, flushSync, hydrateRoot } from '../src/index.js';
import { mount } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';
import * as ServerRT from 'octane/server';
import {
	LateComponent,
	LateInDocument,
	LateInPortal,
	LateOnClick,
	LateRows,
	LateTags,
} from './_fixtures/head-late-content.tsrx';

const server = loadServerFixture('packages/octane/tests/_fixtures/head-late-content.tsrx');

const late = (doc: Document = document) =>
	[...doc.head.querySelectorAll('[data-late]')].map(
		(el) =>
			`${el.localName}:${el.textContent || el.getAttribute('content') || el.getAttribute('href')}`,
	);

function openFrame(): { doc: Document; close: () => void } {
	const frame = document.createElement('iframe');
	document.body.append(frame);
	return { doc: frame.contentDocument!, close: () => frame.remove() };
}

afterEach(() => {
	for (const el of document.head.querySelectorAll('[data-late]')) el.remove();
});

// The element around the content is new and not in the page yet, so it still
// belongs to its template's document, which has no head.
describe('head tags in content that a component shows later', () => {
	it('adds, updates and removes the tags with the content', () => {
		const page = mount(LateTags as any, { open: false, text: 'One' });
		expect(late()).toEqual([]);

		page.update(LateTags as any, { open: true, text: 'One' });
		expect(late().sort()).toEqual(['link:/late', 'meta:One', 'title:One']);
		expect(page.find('.panel').innerHTML).toContain('<p>One</p>');

		page.update(LateTags as any, { open: true, text: 'Two' });
		expect(late().sort()).toEqual(['link:/late', 'meta:Two', 'title:Two']);

		page.update(LateTags as any, { open: false, text: 'Two' });
		expect(late()).toEqual([]);

		page.update(LateTags as any, { open: true, text: 'Three' });
		expect(late().sort()).toEqual(['link:/late', 'meta:Three', 'title:Three']);
		page.unmount();
		expect(late()).toEqual([]);
	});

	it('adds the tags of content that is open from the start', () => {
		const page = mount(LateTags as any, { open: true, text: 'One' });
		expect(late().sort()).toEqual(['link:/late', 'meta:One', 'title:One']);
		page.unmount();
		expect(late()).toEqual([]);
	});

	it('adds and removes the tags when a click opens and closes the content', () => {
		const page = mount(LateOnClick as any);
		page.click('button');
		expect(late().sort()).toEqual(['link:/late', 'meta:One', 'title:One']);
		page.click('button');
		expect(late()).toEqual([]);
		page.click('button');
		expect(late().sort()).toEqual(['link:/late', 'meta:One', 'title:One']);
		page.unmount();
		expect(late()).toEqual([]);
	});

	it('adds the title of a component in the content', () => {
		const page = mount(LateComponent as any, { open: false, text: 'One' });
		page.update(LateComponent as any, { open: true, text: 'One' });
		expect(late()).toEqual(['title:One']);
		page.unmount();
		expect(late()).toEqual([]);
	});

	it('adds the title of a new list row', () => {
		const page = mount(LateRows as any, { rows: [] });
		page.update(LateRows as any, { rows: ['a', 'b'] });
		expect(late()).toEqual(['title:a', 'title:b']);
		page.unmount();
		expect(late()).toEqual([]);
	});

	it('adds the title after hydration', async () => {
		const { html } = await ServerRT.renderToString(server.LateTags, { open: false, text: 'One' });
		const container = document.createElement('div');
		container.innerHTML = html;
		document.body.append(container);
		const root = hydrateRoot(container, LateTags as any, { open: false, text: 'One' });
		flushSync(() => {});
		flushSync(() => root.render(LateTags as any, { open: true, text: 'One' }));
		expect(late().sort()).toEqual(['link:/late', 'meta:One', 'title:One']);
		root.unmount();
		container.remove();
		expect(late()).toEqual([]);
	});

	it('uses the head of the frame that the page is in', () => {
		const { doc, close } = openFrame();
		const container = doc.createElement('div');
		doc.body.append(container);
		const root = createRoot(container);
		flushSync(() => root.render(LateTags as any, { open: false, text: 'One' }));
		flushSync(() => root.render(LateTags as any, { open: true, text: 'One' }));
		expect(late(doc).sort()).toEqual(['link:/late', 'meta:One', 'title:One']);
		expect(late()).toEqual([]);
		root.unmount();
		expect(late(doc)).toEqual([]);
		close();
	});

	it('adds the title when the page renders the whole document', () => {
		const doc = document.implementation.createHTMLDocument('');
		const root = createRoot(doc);
		flushSync(() => root.render(LateInDocument as any, { open: false, text: 'One' }));
		flushSync(() => root.render(LateInDocument as any, { open: true, text: 'One' }));
		expect(late(doc)).toEqual(['title:One']);
		expect(late()).toEqual([]);
		expect(doc.querySelector('main')!.textContent).toBe('One');
		flushSync(() => root.render(LateInDocument as any, { open: false, text: 'One' }));
		expect(late(doc)).toEqual([]);
		root.unmount();
	});

	it('uses the head of the frame that a portal renders into', () => {
		const { doc, close } = openFrame();
		const page = mount(LateInPortal as any, { open: false, text: 'One', target: doc.body });
		page.update(LateInPortal as any, { open: true, text: 'One', target: doc.body });
		expect(late(doc)).toEqual(['title:One']);
		expect(late()).toEqual([]);
		page.unmount();
		expect(late(doc)).toEqual([]);
		close();
	});
});
