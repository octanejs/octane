import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'octane/server';
import { flushSync, startTransition } from '../src/index.js';
import { __runOnCatch } from '../src/internal/client.js';
import { act, mount, nextPaint } from './_helpers';
import { loadCompiledFixtureSource, loadServerFixture } from './_server-fixture';
import {
	RenderBoundary,
	ResetIdentityBoundary,
	ReportingBoundary,
	EffectBoundary,
	ResetsAtOnce,
	Nested,
	ReloadInCatch,
	ReloadInErrorBoundary,
	ReloadBelowPending,
	StatefulInside,
	ChildrenBoundaryHost,
} from './_fixtures/try-catch.tsrx';

describe('tryBlock — render errors', () => {
	it('catches a child render error and shows the fallback', () => {
		const r = mount(RenderBoundary, { bang: true });
		expect(r.findAll('.ok')).toHaveLength(0);
		expect(r.find('.caught .msg').textContent).toBe('render boom');
		r.unmount();
	});

	it('renders the try body when the child does not throw', () => {
		const r = mount(RenderBoundary, { bang: false });
		expect(r.find('.ok').textContent).toBe('rendered');
		expect(r.findAll('.caught')).toHaveLength(0);
		r.unmount();
	});

	it('reset() re-attempts the try body', () => {
		const r = mount(RenderBoundary, { bang: true });
		expect(r.find('.caught .msg').textContent).toBe('render boom');
		// Make subsequent renders safe, then click reset.
		r.update(RenderBoundary, { bang: false });
		// Still in catch (props update doesn't auto-retry — reset does).
		r.click('.caught button');
		expect(r.find('.ok').textContent).toBe('rendered');
		expect(r.findAll('.caught')).toHaveLength(0);
		r.unmount();
	});

	it('renders children through a fragment hole and catches their render error', () => {
		const r = mount(ChildrenBoundaryHost, { bang: false });
		expect(r.find('.host .ok').textContent).toBe('rendered');
		r.unmount();
		const failed = mount(ChildrenBoundaryHost, { bang: true });
		expect(failed.findAll('.ok')).toHaveLength(0);
		expect(failed.find('.host .caught').textContent).toBe('render boom');
		failed.unmount();
	});

	it('gives the catch arm one reset function across renders', () => {
		const resets: Array<() => void> = [];
		const r = mount(ResetIdentityBoundary, { label: 'first', resets });
		r.update(ResetIdentityBoundary, { label: 'second', resets });
		expect(r.find('.caught').textContent).toBe('second');
		expect(resets).toHaveLength(2);
		expect(resets[1]).toBe(resets[0]);
		r.unmount();
	});
});

// Without a @pending, the error stays until the content has its data, as in React.
describe.each([
	['@try', ReloadInCatch],
	['ErrorBoundary', ReloadInErrorBoundary],
] as const)('reset() in %s, when the content has to load again', (_name, Page) => {
	/** Shows the error of a failed request. Each click on its button starts a new one. */
	async function openFailed(press: (reset: () => void) => void, belowPending = false) {
		const requests: PromiseWithResolvers<string>[] = [];
		const ask = () => requests.push(Promise.withResolvers<string>());
		ask();
		const page = mount(belowPending ? ReloadBelowPending : Page, {
			page: Page,
			request: () => requests.at(-1)!.promise,
			again: (reset: () => void) => {
				ask();
				press(reset);
			},
		});
		await act(() => requests[0].reject(new Error('first')));
		expect(page.html()).toContain('first');
		return { page, requests };
	}

	it.each([
		['an ordinary update', (reset: () => void) => reset()],
		['flushSync', (reset: () => void) => flushSync(reset)],
		['a transition', (reset: () => void) => startTransition(reset)],
	])('shows the content once the data is there (%s)', async (_how, press) => {
		const { page, requests } = await openFailed(press);
		try {
			await act(() => page.click('button'));
			expect(page.find('button').textContent).toBe('first');

			await act(() => requests[1].resolve('orders'));
			expect(page.findAll('button')).toHaveLength(0);
			expect(page.find('.ok').textContent).toBe('orders');
		} finally {
			page.unmount();
		}
	});

	it('shows the content after a transition below another @pending', async () => {
		const { page, requests } = await openFailed((reset) => startTransition(reset), true);
		try {
			await act(() => page.click('button'));
			expect(page.find('button').textContent).toBe('first');

			await act(() => requests[1].resolve('orders'));
			expect(page.findAll('button')).toHaveLength(0);
			expect(page.find('.ok').textContent).toBe('orders');
		} finally {
			page.unmount();
		}
	});

	it('uses the new request of a second click while the first one is still open', async () => {
		const { page, requests } = await openFailed((reset) => reset());
		try {
			await act(() => page.click('button'));
			await act(() => page.click('button'));
			await act(() => requests[2].resolve('orders'));
			expect(page.findAll('button')).toHaveLength(0);
			expect(page.find('.ok').textContent).toBe('orders');
		} finally {
			page.unmount();
		}
	});

	it('shows the new error, and its button works again', async () => {
		const { page, requests } = await openFailed((reset) => reset());
		try {
			await act(() => page.click('button'));
			await act(() => requests[1].reject(new Error('second')));
			expect(page.find('button').textContent).toBe('second');

			await act(() => page.click('button'));
			await act(() => requests[2].resolve('orders'));
			expect(page.findAll('button')).toHaveLength(0);
			expect(page.find('.ok').textContent).toBe('orders');
		} finally {
			page.unmount();
		}
	});
});

describe('catch-arm reporting', () => {
	it('reports once per catch entry before rendering its fallback', () => {
		const state = { reported: undefined as unknown };
		const report = vi.fn((error: unknown) => {
			state.reported = error;
		});
		const props = { bang: false, label: 'first', state, report };
		const r = mount(ReportingBoundary, props);
		try {
			expect(r.find('.ok').textContent).toBe('rendered');
			expect(report).not.toHaveBeenCalled();
			r.update(ReportingBoundary, { ...props, bang: true });
			expect(r.find('.reported-catch').getAttribute('data-reported')).toBe('true');
			expect(report).toHaveBeenCalledTimes(1);
			r.update(ReportingBoundary, { ...props, bang: true, label: 'second' });
			expect(r.find('.reported-catch span').textContent).toBe('second:render boom');
			expect(report).toHaveBeenCalledTimes(1);
			r.click('.reported-catch button');
			expect(r.find('.reported-catch').getAttribute('data-reported')).toBe('true');
			expect(report).toHaveBeenCalledTimes(2);
			r.update(ReportingBoundary, props);
			r.click('.reported-catch button');
			expect(r.find('.ok').textContent).toBe('rendered');
			expect(report).toHaveBeenCalledTimes(2);
		} finally {
			r.unmount();
		}
	});

	it('passes a reporting failure to the ancestor boundary', () => {
		const report = vi.fn(() => {
			throw new Error('delegated');
		});
		const r = mount(ReportingBoundary, { bang: true, label: '', state: {}, report });
		try {
			expect(r.find('.reporting-outer').textContent).toBe('Error: delegated');
			expect(report).toHaveBeenCalledTimes(1);
		} finally {
			r.unmount();
		}
	});

	it('rejects reporting outside the direct catch arm', () => {
		const report = vi.fn();
		const invalidCatchArm = /active catch arm|Minified Octane error #350;/;
		expect(() => __runOnCatch(report)).toThrow(invalidCatchArm);
		const r = mount(ReportingBoundary, {
			bang: true,
			label: '',
			state: {},
			report,
			fromChild: true,
		});
		try {
			expect(r.find('.reporting-outer').textContent).toMatch(invalidCatchArm);
			expect(report).not.toHaveBeenCalled();
		} finally {
			r.unmount();
		}
	});

	it('reports a server catch before rendering its fallback', async () => {
		const server = loadServerFixture<{ ReportingBoundary: typeof ReportingBoundary }>(
			'packages/octane/tests/_fixtures/try-catch.tsrx',
		);
		const state = { reported: undefined as unknown };
		const report = vi.fn((error: unknown) => {
			state.reported = error;
		});
		const { html } = await renderToString(server.ReportingBoundary, {
			bang: true,
			label: 'server',
			state,
			report,
		});
		const container = document.createElement('div');
		container.innerHTML = html;
		expect(container.querySelector('.reported-catch')?.getAttribute('data-reported')).toBe('true');
		expect(container.querySelector('.reported-catch span')?.textContent).toBe('server:render boom');
		expect(report).toHaveBeenCalledTimes(1);
	});
});

describe('tryBlock — effect errors', () => {
	it('catches an effect throw and swaps to fallback', async () => {
		const r = mount(EffectBoundary, { bang: false });
		expect(r.find('.ok').textContent).toBe('ok-for-now');

		// Trigger the effect to throw on the next render.
		r.update(EffectBoundary, { bang: true });
		// Effect bodies run after paint — wait.
		await nextPaint();
		expect(r.findAll('.ok')).toHaveLength(0);
		expect(r.find('.caught .msg').textContent).toBe('effect boom');
		r.unmount();
	});

	describe.each(['ref', 'layout effect'] as const)('a fallback that resets at once, %s', (from) => {
		it('stops after a limit and shows that error further out', async () => {
			// Without a limit, this goes on until the part stops failing.
			const state = { fails: 500 };
			const r = mount(ResetsAtOnce, { from, state });
			await act(() => {});
			expect(r.find('.outer').textContent).toMatch(
				/Maximum update depth exceeded|Minified Octane error #1;/,
			);
			// Without an onCaughtError, nobody hears of the part's own error otherwise.
			expect(r.find('.cause').textContent).toBe('part');
			expect(500 - state.fails).toBeLessThan(60);
			r.unmount();
		});

		it('counts again after every update, and not the ones before', async () => {
			const state = { fails: 50 };
			const r = mount(ResetsAtOnce, { from, state, version: 0 });
			await act(() => {});
			for (let version = 1; version < 4; version++) {
				expect(r.find('.ok').textContent).toBe('ok');
				state.fails = 50;
				await act(() => r.update(ResetsAtOnce, { from, state, version }));
			}
			expect(r.find('.ok').textContent).toBe('ok');
			r.unmount();
		});
	});
});

describe('tryBlock — nesting', () => {
	it('inner boundary catches its own subtree before outer sees it', () => {
		const r = mount(Nested);
		expect(r.find('.inner-msg').textContent).toBe('inner: always');
		expect(r.findAll('.outer-msg')).toHaveLength(0);
		expect(r.find('.outer')).not.toBeNull(); // outer still rendered fine
		r.unmount();
	});
});

describe('tryBlock — stateful try body', () => {
	it('does not switch to catch on state-only re-renders', () => {
		const r = mount(StatefulInside);
		expect(r.find('button').textContent).toBe('0');
		r.click('#inc');
		r.click('#inc');
		expect(r.find('button').textContent).toBe('2');
		expect(r.findAll('.caught')).toHaveLength(0);
		r.unmount();
	});
});

// A parent render can rebuild a JSX ErrorBoundary's fallback and then roll back
// because a later sibling suspends the root. A descendant that throws afterwards
// must get the fallback the committed render described, not the abandoned one.
const ROLLED_BACK_CATCH = `
import { ErrorBoundary, use, useLayoutEffect, useState } from 'octane';
function Gate(props) @{ if (props.gate) use(props.gate); <u>{'gate'}</u> }
function Fails(props) @{
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => { props.controls.fail = () => setFailed(true); });
  if (failed) throw new Error('boom');
  <q>{'ok'}</q>
}
export function ElementApp(props) @{
  <main>
    <b>{props.selection as string}</b>
    <ErrorBoundary fallback={<p>{('caught ' + props.selection) as string}</p>}>
      <Fails controls={props.controls} />
    </ErrorBoundary>
    <Gate gate={props.gate} />
  </main>
}
export function RenderPropApp(props) @{
  <main>
    <b>{props.selection as string}</b>
    <ErrorBoundary fallback={(error) => <p>{(error.message + ' ' + props.selection) as string}</p>}>
      <Fails controls={props.controls} />
    </ErrorBoundary>
    <Gate gate={props.gate} />
  </main>
}
`;

describe.each([false, true])('ErrorBoundary after a rolled-back root render (dev=%s)', (dev) => {
	const { ElementApp, RenderPropApp } = loadCompiledFixtureSource<
		Record<'ElementApp' | 'RenderPropApp', any>
	>(ROLLED_BACK_CATCH, {
		id: `/src/rolled-back-catch-${dev ? 'dev' : 'prod'}.tsrx`,
		mode: 'client',
		compileOptions: { strong: true, dev, hmr: false },
	});
	const never = () => new Promise<never>(() => {});
	const fallbacks = [
		['element', ElementApp, 'caught'],
		['render-prop', RenderPropApp, 'boom'],
	] as const;

	describe.each(fallbacks)('%s fallback', (_name, App, prefix) => {
		const fallback = (root: ReturnType<typeof mount>) =>
			root.findAll('p').map((node) => node.textContent);

		it('builds the fallback from the committed props', () => {
			const controls = {} as { fail(): void };
			const root = mount(App, { selection: 'A', controls });
			try {
				root.update(App, { selection: 'X', gate: never(), controls });
				expect(root.find('b').textContent).toBe('A');

				flushSync(() => controls.fail());
				expect(root.findAll('q')).toHaveLength(0);
				expect(fallback(root)).toEqual([`${prefix} A`]);
			} finally {
				root.unmount();
			}
		});

		it('builds the fallback from the committed props after a suspended transition', async () => {
			const controls = {} as { fail(): void };
			const root = mount(App, { selection: 'A', controls });
			try {
				startTransition(() => root.update(App, { selection: 'X', gate: never(), controls }));
				await act(() => {});
				expect(root.find('b').textContent).toBe('A');

				flushSync(() => controls.fail());
				expect(fallback(root)).toEqual([`${prefix} A`]);
			} finally {
				root.unmount();
			}
		});

		it('builds the fallback from a later commit', () => {
			const controls = {} as { fail(): void };
			const root = mount(App, { selection: 'A', controls });
			try {
				root.update(App, { selection: 'X', gate: never(), controls });
				root.update(App, { selection: 'C', controls });
				expect(root.find('b').textContent).toBe('C');

				flushSync(() => controls.fail());
				expect(fallback(root)).toEqual([`${prefix} C`]);
			} finally {
				root.unmount();
			}
		});
	});
});
