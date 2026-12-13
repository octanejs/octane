/** @jsxImportSource octane */
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@octanejs/testing-library';
import { ProfilerTab } from '../src/panel/ProfilerTab';
import { OctaneDevtoolsEventClient } from '../src/client';

// globals: false in the octane-devtools vitest project — @octanejs/testing-library's
// auto-cleanup side effect only registers when a global afterEach exists, so this
// file registers it itself (same pattern as components-tab.test.tsx).
afterEach(() => cleanup());

describe('ProfilerTab', () => {
	it('renders the ranked summary and recent commits from a profile event', async () => {
		const client = new OctaneDevtoolsEventClient();
		render(<ProfilerTab client={client} />);

		// The tab subscribes to 'profile' inside a useEffect, already live by the time
		// render() returns (see components-tab.test.tsx for why this ordering matters).
		client.emit('profile', {
			summaries: [
				{
					componentId: 'c1',
					component: 'SlowList',
					file: 'x.tsrx',
					attempts: 5,
					completed: 5,
					suspended: 0,
					errored: 0,
					bails: 0,
					totalSelfTime: 12.5,
					maxInclusiveTime: 20,
					averageSelfTime: 2.5,
					averageQueueDelay: 1,
					dominantCause: 'state',
				},
			],
			recentEvents: [
				{
					component: 'SlowList',
					phase: 'update',
					outcome: 'completed',
					selfDuration: 2.5,
					duration: 4,
					queueDelay: 1,
					causes: ['state'],
				},
			],
			timings: [],
		});

		expect(await screen.findByText('SlowList')).toBeInTheDocument();
		expect(screen.getByText(/12\.5/)).toBeInTheDocument(); // totalSelfTime
		expect(screen.getByText(/update/)).toBeInTheDocument(); // commit phase
		expect(screen.queryByText(/slowest handlers/i)).toBeNull();
	});

	it('ranks handler, effect and render call sites by self time', async () => {
		const client = new OctaneDevtoolsEventClient();
		render(<ProfilerTab client={client} />);
		client.emit('profile', {
			summaries: [
				{
					componentId: 'c1',
					component: 'Table',
					file: 'Table.tsrx',
					attempts: 1,
					completed: 1,
					suspended: 0,
					errored: 0,
					bails: 0,
					totalSelfTime: 3,
					maxInclusiveTime: 3,
					averageSelfTime: 3,
					averageQueueDelay: 0,
					dominantCause: 'mount',
				},
			],
			recentEvents: [],
			timings: [
				{
					kind: 'handler',
					name: 'click',
					component: 'Table',
					source: 'Table.tsrx:42:8',
					calls: 3,
					totalTime: 141.5,
					maxTime: 72.25,
					slowCalls: 3,
					longTasks: 2,
				},
				{
					kind: 'render',
					name: 'Table',
					component: 'Table',
					source: 'Table.tsrx:5:0',
					calls: 1,
					totalTime: 3,
					maxTime: 3,
					slowCalls: 0,
					longTasks: 0,
				},
			],
		});

		expect(await screen.findByText(/slowest handlers, effects and renders/i)).toBeInTheDocument();
		const site = screen.getByText('click in Table');
		expect(site).toHaveAttribute('title', 'Table.tsrx:42:8');
		const cells = [...site.closest('tr')!.querySelectorAll('td')].map((td) => td.textContent);
		expect(cells).toEqual(['handler', 'click in Table', '3', '141.5', '72.3', '3', '2']);
	});

	it('lists call-site timings when no component render was recorded', async () => {
		const client = new OctaneDevtoolsEventClient();
		render(<ProfilerTab client={client} />);
		// As after clear() and a slow handler that sets no state.
		client.emit('profile', {
			summaries: [],
			recentEvents: [],
			timings: [
				{
					kind: 'handler',
					name: 'click',
					component: 'Table',
					source: 'Table.tsrx:42:8',
					calls: 1,
					totalTime: 140,
					maxTime: 140,
					slowCalls: 1,
					longTasks: 1,
				},
			],
		});

		expect(await screen.findByText('click in Table')).toBeInTheDocument();
		expect(screen.queryByText(/no profiling data/i)).toBeNull();
		expect(screen.queryByText(/slowest components/i)).toBeNull();
	});

	it('shows an empty state before any profile event', () => {
		const client = new OctaneDevtoolsEventClient();
		render(<ProfilerTab client={client} />);
		expect(screen.getByText(/no profiling data/i)).toBeInTheDocument();
	});
});
