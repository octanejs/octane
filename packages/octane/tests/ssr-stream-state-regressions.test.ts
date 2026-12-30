import { describe, expect, it, vi } from 'vitest';
import * as ServerRuntime from 'octane/server';
import { prerender } from 'octane/static';
import { resetStreamRuntimeGlobals } from './_server-stream.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

function evalServer(source: string, filename: string): Record<string, any> {
	return loadCompiledFixtureSource(source, {
		id: filename,
		mode: 'server',
		compileOptions: { mode: 'server' },
	});
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

function collector() {
	const chunks: string[] = [];
	let finish!: () => void;
	const ended = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return {
		chunks,
		ended,
		destination: {
			write: (chunk: string) => chunks.push(chunk),
			end: () => finish(),
		},
	};
}

function boundaryIds(html: string): string[] {
	return [...html.matchAll(/data-oct-b="([^"]+)"/g)].map((match) => match[1]);
}

function activateChunks(chunks: string[]): HTMLElement {
	const container = document.createElement('div');
	document.body.appendChild(container);
	container.innerHTML = chunks.join('');
	for (const script of Array.from(container.querySelectorAll('script'))) {
		if (script.getAttribute('type') === 'application/json') continue;
		// eslint-disable-next-line no-eval
		(0, eval)(script.textContent || '');
		script.remove();
	}
	return container;
}

it.each([
	'<!-- data-oct-b=" -->',
	`<!-- data-oct-b="unknown" data-oct-b="unknown" data-oct-b='single' data-oct-b=" -->`,
])('reveals nested children beside marker-like raw comments: %s', async (comment) => {
	const parent = deferred<string>();
	const children = deferred<string>();
	const output = collector();
	const errors: unknown[] = [];
	const { createElement: h, Suspense, use, renderToPipeableStream } = ServerRuntime;
	const Child = ({ id }: { id: number }) => h('b', { 'data-row': id }, use(children.promise) + id);
	const child = (id: number) =>
		h(Suspense, { fallback: h('i', null, 'child waiting') }, h(Child, { id }));
	const Group = () => {
		use(parent.promise);
		return h(
			'section',
			null,
			child(0),
			h('span', { dangerouslySetInnerHTML: { __html: comment } }),
			child(1),
		);
	};
	const App = () =>
		h('main', null, h(Suspense, { fallback: h('p', null, 'parent waiting') }, h(Group)));
	const stream = renderToPipeableStream(h(App), undefined, {
		timeoutMs: 1000,
		onError: (error) => errors.push(error),
	});
	stream.pipe({
		write(chunk) {
			output.chunks.push(chunk);
			if (output.chunks.length === 1) parent.resolve('ready');
			if (output.chunks.length === 2) children.resolve('row:');
			return true;
		},
		end: output.destination.end,
	});
	try {
		await output.ended;
		expect(errors).toEqual([]);
		const container = activateChunks(output.chunks);
		try {
			expect(Array.from(container.querySelectorAll('b'), (row) => row.textContent)).toEqual([
				'row:0',
				'row:1',
			]);
			expect(container.querySelector('i, p')).toBeNull();
		} finally {
			container.remove();
		}
	} finally {
		stream.abort();
		resetStreamRuntimeGlobals();
	}
});

it('retires fallback descendants below a non-suspending owner after a sibling render retry', async () => {
	const parent = deferred<string>();
	const never = new Promise<string>(() => {});
	const output = collector();
	const errors: unknown[] = [];
	const { createElement: h, Suspense, use, useState, renderToPipeableStream } = ServerRuntime;
	const Child = () => h('b', null, use(never));
	const fallback = h(
		Suspense,
		{ fallback: h('i', null, 'unused') },
		h('section', null, h(Suspense, { fallback: h('i', null, 'child waiting') }, h(Child))),
	);
	const Ready = () => h('strong', null, use(parent.promise));
	const RetryingSibling = () => {
		const [phase, setPhase] = useState(0);
		if (phase === 0) setPhase(1);
		return h('span', null, 'sibling ' + phase);
	};
	const App = () => h('main', null, h(Suspense, { fallback }, h(Ready)), h(RetryingSibling));
	const stream = renderToPipeableStream(h(App), undefined, {
		timeoutMs: 1000,
		onError: (error) => errors.push(error),
	});
	stream.pipe({
		write(chunk) {
			output.chunks.push(chunk);
			if (output.chunks.length === 1) parent.resolve('parent ready');
			return true;
		},
		end: output.destination.end,
	});
	try {
		await output.ended;
		expect(errors).toEqual([]);
		const container = activateChunks(output.chunks);
		try {
			expect(container.querySelector('main')?.textContent).toBe('parent readysibling 1');
			expect(container.querySelector('i, section')).toBeNull();
		} finally {
			container.remove();
		}
	} finally {
		stream.abort();
		resetStreamRuntimeGlobals();
	}
});

it('keeps a later boundary streaming after an earlier sibling has completed', async () => {
	const first = deferred<string>();
	const last = deferred<string>();
	const output = collector();
	const errors: unknown[] = [];
	const { createElement: h, Suspense, use, renderToPipeableStream } = ServerRuntime;
	const Child = ({ promise }: { promise: Promise<string> }) => h('b', null, use(promise));
	const App = () =>
		h(
			'main',
			null,
			h(
				Suspense,
				{ fallback: h('i', null, 'first waiting') },
				h(Child, { promise: first.promise }),
			),
			h(Suspense, { fallback: h('i', null, 'last waiting') }, h(Child, { promise: last.promise })),
		);
	let ended = false;
	void output.ended.then(() => {
		ended = true;
	});
	const stream = renderToPipeableStream(App, undefined, { onError: (error) => errors.push(error) });
	stream.pipe(output.destination);
	try {
		await vi.waitFor(() => expect(output.chunks.join('')).toContain('last waiting'));
		first.resolve('first ready');
		await vi.waitFor(() => expect(output.chunks.join('')).toContain('first ready'));
		expect(ended).toBe(false);
		last.resolve('last ready');
		await output.ended;
		expect(errors).toEqual([]);
		const container = activateChunks(output.chunks);
		try {
			expect(container.querySelector('main')?.textContent).toBe('first readylast ready');
			expect(container.querySelector('i')).toBeNull();
		} finally {
			container.remove();
		}
	} finally {
		stream.abort();
		resetStreamRuntimeGlobals();
	}
});

it('keeps revealed resources while repeatedly discarding a completed boundary fallback', async () => {
	const fixture = loadCompiledFixtureSource(
		`
		import { use, useId, preload, preinit } from 'octane';
		function Prefix() @{
			preload('/established-replay.css', {as:'style',integrity:'established'});
			<span class="prefix"><style>:global(.prefix) { --established-replay: 1; }</style>prefix</span>
		}
		function Ready(p) @{
			const id=useId();
			preload('/accepted-replay.css', {as:'style'});
			<b class="ready" id={id}><style>:global(.ready) { --accepted-replay: 1; }</style>{p.value as string}</b>
		}
		function Discarded() @{
			preinit('/established-replay.css', {as:'style',precedence:'discarded'});
			preload('/discarded-replay.js', {as:'script'});
			<i class="discarded"><style>:global(.discarded) { --discarded-replay: 1; }</style>discarded</i>
		}
		function Boundary(p) @{
			@try { const value=use(p.promise); <Ready value={value} /> }
			@pending { @if(p.late()) { <Discarded /> } @else { <i>waiting</i> } }
		}
		export function App(p) @{
			<main><Prefix /><Boundary promise={p.first} late={p.late} /><Boundary promise={p.second} late={() => false} /><Boundary promise={p.third} late={() => false} /></main>
		}
	`,
		{ id: 'ssr-repeated-fallback-resources.tsrx', mode: 'server' },
	);
	const first = deferred<string>(),
		second = deferred<string>(),
		third = deferred<string>();
	const output = collector();
	const errors: unknown[] = [];
	let late = false;
	const stream = ServerRuntime.renderToPipeableStream(
		fixture.App,
		{ first: first.promise, second: second.promise, third: third.promise, late: () => late },
		{ onError: (error) => errors.push(error) },
	);
	stream.pipe(output.destination);
	try {
		await vi.waitFor(() => expect(output.chunks.join('')).toContain('--established-replay'));
		late = true;
		first.resolve('first ready');
		await vi.waitFor(() => expect(output.chunks.join('')).toContain('first ready'));
		expect(output.chunks.join('')).toContain('--accepted-replay');
		second.resolve('second ready');
		await vi.waitFor(() => expect(output.chunks.join('')).toContain('second ready'));
		third.resolve('third ready');
		await output.ended;
		expect(errors).toEqual([]);
		expect(output.chunks.join('')).not.toContain('--discarded-replay');
		expect(output.chunks.join('')).not.toContain('/discarded-replay.js');
		const container = activateChunks(output.chunks);
		try {
			expect(container.querySelector('main')?.textContent).toBe(
				'prefixfirst readysecond readythird ready',
			);
			const ids = Array.from(container.querySelectorAll('b'), (node) => node.id);
			expect(ids.every(Boolean)).toBe(true);
			expect(new Set(ids).size).toBe(ids.length);
		} finally {
			container.remove();
		}
	} finally {
		stream.abort();
		resetStreamRuntimeGlobals();
	}
});

const mod = evalServer(
	`
    import { Suspense, use, useId, useState } from 'octane';

    export function DiscardedBoundary(props) @{
      const [settled, setSettled] = useState(false);
      if (!settled) setSettled(true);
      <main id="discarded-boundary-probe">
        @if (!settled) {
          @try {
            const value = use(props.promise);
            <span class="discarded-content">{value as string}</span>
          } @pending {
            <span class="discarded-fallback">{'discarded'}</span>
          }
        } @else {
          <span class="settled-content">{'settled'}</span>
        }
      </main>
    }

    function AsyncId(props) @{
      <section>
        @try {
          const value = use(props.promise);
          const id = useId();
          props.observe(props.label, id);
          <span class={props.label} data-boundary-id={id}>{value as string}</span>
        } @pending {
          <i>{'waiting'}</i>
        }
      </section>
    }
    function ShellId(props) @{
      const id = useId();
      props.observe('shell', id);
      <footer data-shell-id={id}>{'shell'}</footer>
    }
    export function StaggeredIds(props) @{
      <main>
        <AsyncId label="alpha" promise={props.alpha} observe={props.observe} />
        <AsyncId label="beta" promise={props.beta} observe={props.observe} />
        <ShellId observe={props.observe} />
      </main>
    }

		export function PendingInsideFallback(props) @{
			@try {
				const value = use(props.outer);
				<main class="outer-ready">{value as string}</main>
			} @pending {
				@try {
					const value = use(props.inner);
					<span class="fallback-inner-ready">{value as string}</span>
				} @pending {
					<i class="fallback-inner-pending">{'inner pending'}</i>
				}
			}
		}

		function OuterValue(props) @{
			const value = use(props.promise);
			<main>{value as string}</main>
		}
		export function PendingBeforeOuterCatch(props) @{
			@try {
				<>
					@try {
						const value = use(props.inner);
						<span class="content-inner-ready">{value as string}</span>
					} @pending {
						<i class="content-inner-pending">{'inner pending'}</i>
					}
					<OuterValue promise={props.outer} />
				</>
			} @pending {
				<i class="outer-pending">{'outer pending'}</i>
			} @catch (error) {
				<strong class="outer-catch">{error.message as string}</strong>
			}
		}

		function SharedValue(props) @{
			const value = use(props.promise);
			<span data-label={props.label}>{props.label + ':' + value as string}</span>
		}
		function SharedBoundary(props) @{
			@try {
				const value = use(props.promise);
				<span data-label={props.label}>{props.label + ':' + value as string}</span>
			} @pending {
				<i data-waiting={props.label}>{props.label + ':waiting' as string}</i>
			}
		}
		function SharedRecoveringBoundary(props) @{
			<Suspense fallback={<i data-waiting={props.label}>{props.label + ':waiting' as string}</i>}>
				<SharedValue label={props.label} promise={props.promise} />
			</Suspense>
		}
		export function PendingFallbackWithSibling(props) @{
			<main>
				<PendingInsideFallback outer={props.outer} inner={props.inner} />
				<SharedBoundary label="sibling" promise={props.sibling} />
			</main>
		}
		export function SharedAcrossOuterArms(props) @{
			@try {
				const outer = use(props.outer);
				<section class="outer-content">
					<b>{outer as string}</b>
					<SharedBoundary label="content" promise={props.content} />
				</section>
			} @pending {
				<section class="outer-pending">
					<SharedBoundary label="fallback" promise={props.fallback} />
				</section>
			}
		}

		export function RenderPhaseIf(props) @{
			const [flipped, setFlipped] = useState(false);
			if (!flipped) setFlipped(true);
			<main>
				@if (!flipped) {
					<SharedValue label="a" promise={props.a} />
				} @else {
					<SharedValue label="b" promise={props.b} />
				}
			</main>
		}

		export function RenderPhaseSwitch(props) @{
			const [flipped, setFlipped] = useState(false);
			if (!flipped) setFlipped(true);
			<main>
				@switch (flipped) {
					@case false: {
						<SharedValue label="a" promise={props.a} />
					}
					@default: {
						<SharedValue label="b" promise={props.b} />
					}
				}
			</main>
		}

		export function RenderPhaseForEmpty(props) @{
			const [items, setItems] = useState([]);
			if (items.length === 0) setItems([{ id: 'b', promise: props.b }]);
			<main>
				@for (const item of items; key item.id) {
					<SharedValue label={item.id} promise={item.promise} />
				} @empty {
					<SharedValue label="a" promise={props.a} />
				}
			</main>
		}

		export function SingleKeySwitch(props) @{
			const [flipped, setFlipped] = useState(false);
			if (!flipped) setFlipped(true);
			const child = flipped
				? <SharedValue key="b" label="b" promise={props.b} />
				: <SharedValue key="a" label="a" promise={props.a} />;
			<main>{child}</main>
		}

		function WrapperA(props) @{
			<SharedValue label="a" promise={props.promise} />
		}
		function WrapperB(props) @{
			<SharedValue label="b" promise={props.promise} />
		}
		export function DynamicTypeSwitch(props) @{
			const [flipped, setFlipped] = useState(false);
			if (!flipped) setFlipped(true);
			const child = flipped
				? <WrapperB promise={props.b} />
				: <WrapperA promise={props.a} />;
			<main>{child}</main>
		}

		export function HostTypeSwitch(props) @{
			const [flipped, setFlipped] = useState(false);
			if (!flipped) setFlipped(true);
			const child = flipped
				? <section><SharedValue label="b" promise={props.b} /></section>
				: <div><SharedValue label="a" promise={props.a} /></div>;
			<main>{child}</main>
		}

		export function KeyedArraySwitch(props) @{
			const [flipped, setFlipped] = useState(false);
			if (!flipped) setFlipped(true);
			const rows = flipped
				? [
					<SharedValue key="b" label="b" promise={props.b} />,
					<SharedValue key="a" label="a" promise={props.a} />,
				]
				: [
					<SharedValue key="a" label="a" promise={props.a} />,
					<SharedValue key="b" label="b" promise={props.b} />,
				];
			<main>{rows}</main>
		}

		export function LongKeySwitch(props) @{
			const [flipped, setFlipped] = useState(false);
			if (!flipped) setFlipped(true);
			const child = flipped
				? <SharedValue key={props.secondKey} label="b" promise={props.b} />
				: <SharedValue key={props.firstKey} label="a" promise={props.a} />;
			<main>{child}</main>
		}

		export function LongKeyedArraySwitch(props) @{
			const [flipped, setFlipped] = useState(false);
			if (!flipped) setFlipped(true);
			const rows = flipped
				? [
					<SharedValue key={props.secondKey} label="b" promise={props.b} />,
					<SharedValue key={props.firstKey} label="a" promise={props.a} />,
				]
				: [
					<SharedValue key={props.firstKey} label="a" promise={props.a} />,
					<SharedValue key={props.secondKey} label="b" promise={props.b} />,
				];
			<main>{rows}</main>
		}

		export function LongKeyedBoundaries(props) @{
			<main>
				@for (const row of props.items; key row.key) {
					<SharedBoundary label={row.label} promise={row.promise} />
				}
			</main>
		}

		export function LateOuterCatch(props) @{
			@try {
				@try {
					const value = use(props.inner);
					<span class="late-ready">{value as string}</span>
				} @pending {
					<i class="late-pending">{'waiting'}</i>
				}
			} @catch (error) {
				<strong class="late-catch">{error.message as string}</strong>
			}
		}

		type ReplayedPendingProps = {
			discarded: Promise<string>;
			final: Promise<string>;
			fallback: Promise<string>;
		};
		function ReplayedPendingParent(props: ReplayedPendingProps) @{
			const [settled, setSettled] = useState(false);
			if (!settled) setSettled(true);
			@try {
				@if (settled) {
					const value = use(props.final);
					<strong class="replayed-final">{'final:' + value as string}</strong>
				} @else {
					const value = use(props.discarded);
					<strong class="replayed-discarded">{value as string}</strong>
				}
			} @pending {
				<SharedRecoveringBoundary label="fallback" promise={props.fallback} />
			}
		}

		export function ReplayPrunedFallback(props: ReplayedPendingProps & {
			trigger: Promise<string>;
			trailing?: Promise<string>;
		}) @{
			<main>
				<ReplayedPendingParent
					discarded={props.discarded}
					final={props.final}
					fallback={props.fallback}
				/>
				<SharedBoundary label="trigger" promise={props.trigger} />
				@if (props.trailing) {
					<SharedRecoveringBoundary label="trailing" promise={props.trailing} />
				}
			</main>
		}
  `,
	'ssr-stream-state-regressions.tsrx',
);

describe('SSR stream state regressions', () => {
	it('keeps a fallback child reachable when a discarded render completed its parent', async () => {
		const discarded = deferred<string>();
		const final = deferred<string>();
		const fallback = deferred<string>();
		const trigger = deferred<string>();
		const output = collector();
		const onError = vi.fn();
		const stream = ServerRuntime.renderToPipeableStream(
			mod.ReplayPrunedFallback,
			{
				discarded: discarded.promise,
				final: final.promise,
				fallback: fallback.promise,
				trigger: trigger.promise,
			},
			{ onError, timeoutMs: 1000 },
		);
		stream.pipe(output.destination);
		try {
			discarded.resolve('discarded');
			trigger.resolve('ready');
			await vi.waitFor(() => {
				expect(output.chunks.some((chunk) => chunk.includes('trigger:ready'))).toBe(true);
			});

			fallback.resolve('revealed');
			await vi.waitFor(() => {
				expect(output.chunks.some((chunk) => chunk.includes('fallback:revealed'))).toBe(true);
			});
			const intermediate = activateChunks(output.chunks);
			try {
				expect(intermediate.querySelector('[data-label="fallback"]')?.textContent).toBe(
					'fallback:revealed',
				);
				expect(intermediate.querySelector('[data-label="trigger"]')?.textContent).toBe(
					'trigger:ready',
				);
				expect(intermediate.querySelector('.replayed-discarded')).toBeNull();
			} finally {
				intermediate.remove();
				resetStreamRuntimeGlobals();
			}

			final.resolve('kept');
			await output.ended;
			const completed = activateChunks(output.chunks);
			try {
				expect(completed.querySelector('.replayed-final')?.textContent).toBe('final:kept');
				expect(completed.querySelector('[data-label="fallback"]')).toBeNull();
				expect(completed.querySelector('.replayed-discarded')).toBeNull();
				expect(onError).not.toHaveBeenCalled();
			} finally {
				completed.remove();
			}
		} finally {
			stream.abort();
			await output.ended;
			resetStreamRuntimeGlobals();
		}
	});

	it('reports same-wave fallback and sibling failures in discovery order after a render retry', async () => {
		const discarded = deferred<string>();
		const final = deferred<string>();
		const fallback = deferred<string>();
		const trigger = deferred<string>();
		const trailing = deferred<string>();
		const output = collector();
		const errors: unknown[] = [];
		const props = {
			discarded: discarded.promise,
			final: final.promise,
			fallback: fallback.promise,
			trigger: trigger.promise,
			trailing: trailing.promise,
		};
		const stream = ServerRuntime.renderToPipeableStream(mod.ReplayPrunedFallback, props, {
			onError: (error) => errors.push(error),
			timeoutMs: 1000,
		});
		stream.pipe(output.destination);
		try {
			discarded.resolve('discarded');
			trigger.resolve('ready');
			await vi.waitFor(() => {
				expect(output.chunks.some((chunk) => chunk.includes('trigger:ready'))).toBe(true);
			});
			// Keep the parent pending on later passes, so both retained fallbacks
			// remain visible when their data rejects together.
			props.discarded = new Promise<string>(() => {});
			const fallbackError = new Error('fallback failed');
			const trailingError = new Error('trailing failed');
			fallback.reject(fallbackError);
			trailing.reject(trailingError);
			await vi.waitFor(() => expect(errors).toHaveLength(2));
			expect([...errors]).toEqual([fallbackError, trailingError]);
			const visible = activateChunks(output.chunks);
			try {
				expect(visible.querySelector('[data-waiting="fallback"]')?.textContent).toBe(
					'fallback:waiting',
				);
				expect(visible.querySelector('[data-waiting="trailing"]')?.textContent).toBe(
					'trailing:waiting',
				);
			} finally {
				visible.remove();
			}
		} finally {
			stream.abort();
			await output.ended;
			resetStreamRuntimeGlobals();
		}
	});

	it('does not retain a boundary registered by a discarded render-phase pass', async () => {
		const data = deferred<string>();
		const output = collector();
		ServerRuntime.renderToPipeableStream(mod.DiscardedBoundary, {
			promise: data.promise,
		}).pipe(output.destination);

		const shell = output.chunks.join('');
		expect(shell).toContain('class="settled-content"');
		expect(shell).not.toContain('discarded-fallback');
		expect(boundaryIds(shell)).toEqual([]);
		expect(shell).not.toContain('$OCTRC=');

		data.resolve('too late');
		await output.ended;
		expect(output.chunks.join('')).toBe(shell);
	});

	it('keeps staggered sibling boundary IDs unique and stable beside a later shell ID', async () => {
		const alpha = deferred<string>();
		const beta = deferred<string>();
		const output = collector();
		const seen = new Map<string, string[]>();
		const observe = (label: string, id: string) => {
			const values = seen.get(label) ?? [];
			values.push(id);
			seen.set(label, values);
		};
		ServerRuntime.renderToPipeableStream(
			mod.StaggeredIds,
			{ alpha: alpha.promise, beta: beta.promise, observe },
			{ identifierPrefix: 'page-' },
		).pipe(output.destination);

		const shell = output.chunks[0];
		expect(shell).toContain('data-shell-id=":page-in-0:"');

		beta.resolve('beta-ready');
		await vi.waitFor(() => {
			expect(output.chunks.some((chunk) => chunk.includes('beta-ready'))).toBe(true);
		});

		alpha.resolve('alpha-ready');
		await output.ended;

		for (const values of seen.values()) expect(new Set(values).size).toBe(1);
		const stableIds = ['alpha', 'beta', 'shell'].map((label) => seen.get(label)![0]);
		expect(new Set(stableIds).size).toBe(3);
		expect(seen.get('shell')![0]).toBe(':page-in-0:');

		// The transport deliberately carries resolved markup as parsing-safe JSON.
		// Assert the browser-visible reveal and public useId values after the swap
		// runtime activates instead of pinning the private carrier representation.
		const container = activateChunks(output.chunks);
		expect(container.querySelector('.alpha')!.textContent).toBe('alpha-ready');
		expect(container.querySelector('.beta')!.textContent).toBe('beta-ready');
		expect(container.querySelector('.alpha')!.getAttribute('data-boundary-id')).toBe(
			seen.get('alpha')![0],
		);
		expect(container.querySelector('.beta')!.getAttribute('data-boundary-id')).toBe(
			seen.get('beta')![0],
		);
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it('retires unresolved boundaries owned only by a removed fallback', async () => {
		const outer = deferred<string>();
		const inner = deferred<string>();
		const output = collector();
		const onError = vi.fn();
		ServerRuntime.renderToPipeableStream(
			mod.PendingInsideFallback,
			{ outer: outer.promise, inner: inner.promise },
			{ timeoutMs: 80, onError },
		).pipe(output.destination);
		const shell = document.createElement('div');
		shell.innerHTML = output.chunks[0];
		expect(shell.querySelectorAll('template[data-oct-b]')).toHaveLength(2);

		outer.resolve('READY');
		await output.ended;
		const container = activateChunks(output.chunks);
		expect(container.querySelector('.outer-ready')!.textContent).toBe('READY');
		expect(container.querySelector('.fallback-inner-pending')).toBeNull();
		expect(onError).not.toHaveBeenCalled();
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it('retires a removed fallback boundary without losing an independent sibling', async () => {
		const outer = deferred<string>();
		const inner = deferred<string>();
		const sibling = deferred<string>();
		const output = collector();
		const onError = vi.fn();
		ServerRuntime.renderToPipeableStream(
			mod.PendingFallbackWithSibling,
			{ outer: outer.promise, inner: inner.promise, sibling: sibling.promise },
			{ timeoutMs: 80, onError },
		).pipe(output.destination);

		sibling.resolve('READY');
		await vi.waitFor(() => {
			expect(output.chunks.some((chunk) => chunk.includes('sibling:READY'))).toBe(true);
		});
		outer.resolve('OUTER');
		await output.ended;

		const container = activateChunks(output.chunks);
		expect(container.querySelector('.outer-ready')!.textContent).toBe('OUTER');
		expect(container.querySelector('[data-label="sibling"]')!.textContent).toBe('sibling:READY');
		expect(container.querySelector('.fallback-inner-pending')).toBeNull();
		expect(onError).not.toHaveBeenCalled();
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it('retires unresolved content descendants of an errored outer boundary', async () => {
		const outer = deferred<string>();
		const inner = deferred<string>();
		const output = collector();
		const onError = vi.fn();
		ServerRuntime.renderToPipeableStream(
			mod.PendingBeforeOuterCatch,
			{ outer: outer.promise, inner: inner.promise },
			{ timeoutMs: 80, onError },
		).pipe(output.destination);

		// The outer content errors while an inner boundary in it is still pending.
		// The outer catch replaces its content, so the inner boundary is unreachable
		// and the stream ends without waiting for its data.
		outer.reject(new Error('outer failed'));
		await output.ended;
		const container = activateChunks(output.chunks);
		expect(container.querySelector('.outer-catch')?.textContent).toBe('outer failed');
		expect(container.querySelector('.outer-pending')).toBeNull();
		expect(container.querySelector('.content-inner-pending')).toBeNull();
		expect(onError).not.toHaveBeenCalled();
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it('keeps buffered content and pending-arm child caches disjoint', async () => {
		const outer = deferred<string>();
		const fallback = deferred<string>();
		const content = deferred<string>();
		let finished = false;
		const rendering = prerender(mod.SharedAcrossOuterArms, {
			outer: outer.promise,
			fallback: fallback.promise,
			content: content.promise,
		}).then((result) => {
			finished = true;
			return result;
		});

		fallback.resolve('FALLBACK');
		outer.resolve('OUTER');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(finished).toBe(false);

		content.resolve('CONTENT');
		const result = await rendering;
		expect(result.html).toContain('content:CONTENT');
		expect(result.html).not.toContain('content:FALLBACK');
	});

	it('never reintroduces an already-flushed fallback child boundary id', async () => {
		const outer = deferred<string>();
		const inner = deferred<string>();
		const output = collector();
		ServerRuntime.renderToPipeableStream(mod.SharedAcrossOuterArms, {
			outer: outer.promise,
			fallback: inner.promise,
			content: inner.promise,
		}).pipe(output.destination);

		const [outerId, fallbackChildId] = boundaryIds(output.chunks[0]);
		inner.resolve('INNER');
		await vi.waitFor(() => {
			expect(
				output.chunks.some(
					(chunk) =>
						chunk.includes('data-oct-s="' + fallbackChildId + '"') && chunk.includes('INNER'),
				),
			).toBe(true);
		});

		outer.resolve('OUTER');
		await output.ended;
		const outerChunk = output.chunks.find((chunk) =>
			chunk.includes('data-oct-s="' + outerId + '"'),
		)!;
		expect(outerChunk).not.toContain('data-oct-b="' + fallbackChildId + '"');
		const introduced = boundaryIds(outerChunk);
		for (const id of introduced) {
			expect(output.chunks.join('')).toContain('data-oct-s="' + id + '"');
		}

		const container = activateChunks(output.chunks);
		expect(container.querySelector('[data-label="content"]')!.textContent).toBe('content:INNER');
		expect(container.querySelector('[data-label="fallback"]')).toBeNull();
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it.each([
		['@if arm', mod.RenderPhaseIf],
		['@switch arm', mod.RenderPhaseSwitch],
		['@for item/empty arm', mod.RenderPhaseForEmpty],
		['single descriptor key', mod.SingleKeySwitch],
		['dynamic component type', mod.DynamicTypeSwitch],
		['host descriptor type', mod.HostTypeSwitch],
	] as const)(
		'isolates async identity when a render-phase retry switches %s',
		async (_label, App) => {
			const a = deferred<string>();
			const b = deferred<string>();
			let finished = false;
			const rendering = prerender(App, { a: a.promise, b: b.promise }).then((result) => {
				finished = true;
				return result;
			});

			a.resolve('A');
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(finished).toBe(false);
			b.resolve('B');
			const result = await rendering;
			expect(result.html).toContain('b:B');
			expect(result.html).not.toContain('b:A');
		},
	);

	it('preserves keyed descriptor values when a render-phase retry reverses the array', async () => {
		const a = deferred<string>();
		const b = deferred<string>();
		const rendering = prerender(mod.KeyedArraySwitch, { a: a.promise, b: b.promise });
		a.resolve('A');
		b.resolve('B');
		const result = await rendering;
		const labels = [...result.html.matchAll(/data-label="([ab])"[^>]*>([ab]:[AB])/g)].map(
			(match) => [match[1], match[2]],
		);
		expect(labels).toEqual([
			['b', 'b:B'],
			['a', 'a:A'],
		]);
	});

	it('keeps distinct long descriptor keys isolated when a render-phase retry replaces the child', async () => {
		const first = deferred<string>();
		const second = deferred<string>();
		const prefix = 'same-prefix:'.repeat(8);
		let finished = false;
		const rendering = prerender(mod.LongKeySwitch, {
			a: first.promise,
			b: second.promise,
			firstKey: prefix + '\ud800',
			secondKey: prefix + '\ufffd',
		}).then((result) => {
			finished = true;
			return result;
		});

		first.resolve('A');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(finished).toBe(false);
		second.resolve('B');
		const result = await rendering;
		expect(result.html).toContain('data-label="b">b:B</span>');
		expect(result.html).not.toContain('b:A');
	});

	it('preserves long keyed descriptor values when a render-phase retry reverses the array', async () => {
		const first = deferred<string>();
		const second = deferred<string>();
		const prefix = 'same-prefix:'.repeat(8);
		const rendering = prerender(mod.LongKeyedArraySwitch, {
			a: first.promise,
			b: second.promise,
			firstKey: prefix + 'first',
			secondKey: prefix + 'second',
		});
		first.resolve('A');
		second.resolve('B');

		const result = await rendering;
		const labels = [...result.html.matchAll(/data-label="([ab])"[^>]*>([ab]:[AB])/g)].map(
			(match) => [match[1], match[2]],
		);
		expect(labels).toEqual([
			['b', 'b:B'],
			['a', 'a:A'],
		]);
	});

	it('reveals out-of-order streamed boundaries under distinct long keyed items', async () => {
		const first = deferred<string>();
		const second = deferred<string>();
		const prefix = 'same-prefix:'.repeat(8);
		const output = collector();
		ServerRuntime.renderToPipeableStream(mod.LongKeyedBoundaries, {
			items: [
				{ key: prefix + 'first', label: 'a', promise: first.promise },
				{ key: prefix + 'second', label: 'b', promise: second.promise },
			],
		}).pipe(output.destination);

		second.resolve('B');
		await vi.waitFor(() => {
			expect(output.chunks.some((chunk) => chunk.includes('b:B'))).toBe(true);
		});
		first.resolve('A');
		await output.ended;

		const container = activateChunks(output.chunks);
		expect(container.querySelector('[data-label="a"]')?.textContent).toBe('a:A');
		expect(container.querySelector('[data-label="b"]')?.textContent).toBe('b:B');
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it('reveals an outer catch after an inner pending-only boundary rejects', async () => {
		const inner = deferred<string>();
		const output = collector();
		const onError = vi.fn();
		ServerRuntime.renderToPipeableStream(
			mod.LateOuterCatch,
			{ inner: inner.promise },
			{ onError, timeoutMs: 100 },
		).pipe(output.destination);
		const shell = document.createElement('div');
		shell.innerHTML = output.chunks.join('');
		expect(shell.querySelector('.late-pending')?.textContent).toBe('waiting');

		const error = new Error('inner failed');
		inner.reject(error);
		await output.ended;
		expect(onError).not.toHaveBeenCalled();

		const container = activateChunks(output.chunks);
		expect(container.querySelector('.late-pending')).toBeNull();
		expect(container.querySelector('.late-catch')?.textContent).toBe('inner failed');
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it('emits boundary seed scripts as direct carrier siblings and stashes them on swap', async () => {
		const first = deferred<string>();
		const output = collector();
		ServerRuntime.renderToPipeableStream(mod.LongKeyedBoundaries, {
			items: [{ key: 'k0', label: 'a', promise: first.promise }],
		}).pipe(output.destination);

		first.resolve('VALUE-"quoted"');
		await output.ended;

		const segmentHtml = output.chunks.slice(1).join('');
		const raw = document.createElement('div');
		raw.innerHTML = segmentHtml;
		const carrier = raw.querySelector('[data-oct-s]')!;
		const scripts = carrier.querySelectorAll(':scope > script[type="application/json"]');
		expect(scripts).toHaveLength(2);
		expect(scripts[0].hasAttribute('data-octane-stream')).toBe(true);
		expect(scripts[1].hasAttribute('data-oct-seed')).toBe(true);
		expect(JSON.parse(scripts[1].textContent!)).toEqual(['VALUE-"quoted"']);

		const container = activateChunks(output.chunks);
		const [id] = boundaryIds(output.chunks[0]);
		expect(container.querySelector('[data-label="a"]')?.textContent).toBe('a:VALUE-"quoted"');
		expect(JSON.parse((window as any).$OCTS[id])).toEqual(['VALUE-"quoted"']);
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it('direct pipe flushes the shell after onShellReady and reports synchronous destination write errors', async () => {
		const events: string[] = [];
		const pending = deferred<string>();
		const onError = vi.fn();
		const writeError = new Error('dest write failed');

		const stream = ServerRuntime.renderToPipeableStream(
			mod.LongKeyedBoundaries,
			{ items: [{ key: 'k0', label: 'a', promise: pending.promise }] },
			{
				onShellReady() {
					events.push('shellReady');
				},
				onError,
			},
		);
		let ended = false;
		stream.pipe({
			write() {
				events.push('write');
				throw writeError;
			},
			end() {
				ended = true;
			},
		});

		await vi.waitFor(() => {
			expect(onError).toHaveBeenCalledWith(writeError);
		});
		expect(events).toEqual(['shellReady', 'write']);
		expect(ended).toBe(false);
	});

	it('direct pipe reports synchronous destination write errors on zero-pending sync streams', async () => {
		const onError = vi.fn();
		const writeError = new Error('sync dest write failed');
		let ended = false;

		ServerRuntime.renderToPipeableStream(() => '<div>sync</div>', {}, { onError }).pipe({
			write() {
				throw writeError;
			},
			end() {
				ended = true;
			},
		});

		expect(ended).toBe(false);
		expect(onError).toHaveBeenCalledWith(writeError);
	});

	it('skips re-executing flat still-pending fallbacks on post-shell waves', async () => {
		const compiled = evalServer(
			`
			import { use } from 'octane';

			function Read(props: { promise: Promise<string> }) @{
				const value = use(props.promise);
				<span>{value as string}</span>
			}

			function SlowFallback(props: { onRender: () => void }) @{
				props.onRender();
				<p>{'slow-loading'}</p>
			}

			export function App(props: {
				fast: Promise<string>;
				slow: Promise<string>;
				onSlowFallback: () => void;
			}) @{
				<div>
					@try {
						<Read promise={props.fast} />
					} @pending {
						<p>{'fast-loading'}</p>
					}
					@try {
						<Read promise={props.slow} />
					} @pending {
						<SlowFallback onRender={props.onSlowFallback} />
					}
				</div>
			}
			`,
			'flat-pending-fallback-skip.tsrx',
		);

		const fast = deferred<string>();
		const slow = deferred<string>();
		let slowFallbackRuns = 0;

		const output = collector();
		ServerRuntime.renderToPipeableStream(compiled.App, {
			fast: fast.promise,
			slow: slow.promise,
			onSlowFallback: () => {
				slowFallbackRuns++;
			},
		}).pipe(output.destination);
		expect(slowFallbackRuns).toBe(1);

		fast.resolve('FAST');
		await vi.waitFor(() => {
			expect(output.chunks.some((chunk) => chunk.includes('FAST'))).toBe(true);
		});
		// Resolving the fast sibling re-runs a post-shell wave while slow is still
		// pending, without re-rendering slow's already-flushed flat fallback.
		expect(slowFallbackRuns).toBe(1);

		slow.resolve('SLOW');
		await output.ended;
		expect(slowFallbackRuns).toBe(1);

		const container = activateChunks(output.chunks);
		expect(container.textContent).toBe('FASTSLOW');
		container.remove();
		resetStreamRuntimeGlobals();
	});

	it('refreshes per-pass dev checks when NODE_ENV changes between renders', () => {
		const compiled = evalServer(
			`
			export function BadAria(props: { val: string }) @{
				<div aria-bad-toggle-test={props.val}></div>
			}
			`,
			'pass-dev-toggle.tsrx',
		);
		const original = process.env.NODE_ENV;
		const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			process.env.NODE_ENV = 'production';
			const prod = ServerRuntime.renderToString(compiled.BadAria, { val: 'x' });
			expect(prod.html).toContain('aria-bad-toggle-test="x"');
			expect(warn).not.toHaveBeenCalled();

			process.env.NODE_ENV = 'development';
			const dev = ServerRuntime.renderToString(compiled.BadAria, { val: 'x' });
			expect(dev.html).toContain('aria-bad-toggle-test="x"');
			// In the non-folded dev Vitest project, restoring NODE_ENV to development
			// re-enables the SSR attribute warning on the next render pass.
			if (original !== 'production') {
				expect(warn).toHaveBeenCalledTimes(1);
			}
		} finally {
			warn.mockRestore();
			process.env.NODE_ENV = original;
		}
	});
});
