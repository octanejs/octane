import { expect, it, onTestFinished } from 'vitest';
import { startTransition, useLayoutEffect, useState } from 'octane';
import { createScope, type SignalHandle } from 'octane/signals';
import { act, mount } from './_helpers';

function Reader({ count$ }: { count$: SignalHandle<number> }) @{
	<output>{String(count$.get())}</output>
}

function Counter({
	count$,
	commit,
}: {
	count$: SignalHandle<number>;
	commit: (n: number) => void;
}) @{
	const [show, setShow] = useState(false);
	const count = count$.get();
	useLayoutEffect(() => {
		commit(count);
	}, null);
	<button onClick={() => setShow(true)}>
		{String(count)}
		@if (show) {
			<Reader count$={count$} />
		}
	</button>
}

it('keeps urgent signal readers together and presents a queued transition once', async () => {
	const scope = createScope({ scopeKey: 'counter' });
	onTestFinished(() => scope.dispose());
	const count$ = scope.signal$('count', 1);
	const commits: number[] = [];
	const view = mount(Counter, { count$, commit: (n: number) => commits.push(n) });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('1');

	startTransition(() => count$.set(2));
	(view.find('button') as HTMLButtonElement).click();
	await Promise.resolve();
	expect(view.container.textContent).toBe('11');
	await act(() => {});
	expect(view.container.textContent).toBe('22');
	expect(commits).toEqual([1, 1, 2]);
});
