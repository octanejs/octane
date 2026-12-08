import { describe, expect, it } from 'vitest';
import { Activity, ThreadStatus } from './_fixtures/linked-state.tsrx';
import { mount } from './_helpers';

describe('useLinkedState in Strong mode', () => {
	it('keeps the latest error during a thread retry until recovery or a change of owner', () => {
		const ready = { environment: 'local', thread: 'a', loading: false };
		const failed = { ...ready, error: 'Offline' };
		const retry = { ...ready, loading: true };
		const root = mount(ThreadStatus, failed);
		root.update(ThreadStatus, retry);
		expect(root.find('output').textContent).toBe('Offline');
		root.update(ThreadStatus, { ...ready, error: 'Expired' });
		expect(root.find('output').textContent).toBe('Expired');
		root.update(ThreadStatus, retry);
		expect(root.find('output').textContent).toBe('Expired');
		root.update(ThreadStatus, ready);
		expect(root.find('output').textContent).toBe('Ready');
		root.update(ThreadStatus, retry);
		expect(root.find('output').textContent).toBe('Loading');

		for (const other of [
			{ ...retry, thread: 'b' },
			{ ...retry, environment: 'remote' },
		]) {
			root.update(ThreadStatus, failed);
			root.update(ThreadStatus, other);
			expect(root.find('output').textContent).toBe('Loading');
			root.update(ThreadStatus, retry);
			expect(root.find('output').textContent).toBe('Loading');
		}
		root.unmount();
	});

	it('keeps a refreshed comment group open across reordering and resets it on resolution', () => {
		const group = { comments: ['first'], resolved: false };
		const other = { comments: ['other'], resolved: false };
		const root = mount(Activity, { groups: [group, other] });
		const button = root.find('button');
		root.click('button');
		expect(root.find('p').textContent).toBe('first');

		const refreshed = { ...group, comments: ['new', 'first'] };
		root.update(Activity, { groups: [other, refreshed] });
		expect(root.findAll('button')[1]).toBe(button);
		expect(button.getAttribute('aria-expanded')).toBe('true');
		expect(root.find('p').textContent).toBe('new, first');

		const extended = { ...refreshed, comments: [...refreshed.comments, 'reply'] };
		root.update(Activity, { groups: [other, extended] });
		expect(root.findAll('button')[1]).toBe(button);
		expect(root.find('p').textContent).toBe('new, first, reply');

		root.update(Activity, { groups: [other, { ...extended, resolved: true }] });
		const resolved = root.findAll('button')[1];
		expect(resolved).not.toBe(button);
		expect(resolved.getAttribute('aria-expanded')).toBe('false');
		expect(root.container.querySelector('p')).toBeNull();
		root.unmount();
	});
});
