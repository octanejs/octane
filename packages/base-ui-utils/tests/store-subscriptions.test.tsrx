import { describe, expect, it, vi } from 'vitest';
import { useLayoutEffect, type OctaneNode } from 'octane';
import { act, render, screen } from '@octanejs/testing-library';
import { ReactStore } from '../src/store/ReactStore';

const selectors = {
	open: (state: { open: boolean; payload: number }) => state.open,
	payload: (state: { open: boolean; payload: number }) => state.payload,
};

type PopupStore = ReactStore<{ open: boolean; payload: number }, {}, typeof selectors>;
function Popup({ store }: { store: PopupStore }) {
	const open = store.useState('open');
	const payload = store.useState('payload');
	return <output aria-label="popup">{`${open}:${payload}` as string}</output>;
}

describe('store subscriptions', () => {
	// @parity-case ordinary:base-ui-utils-native-store
	it('renders the latest values of every selector after consecutive updates', async () => {
		const store = new ReactStore({ open: false, payload: 0 }, {}, selectors);
		render(<Popup store={store} />);
		expect(screen.getByLabelText('popup').textContent).toBe('false:0');
		await act(() => {
			store.set('payload', 8);
			store.set('open', true);
		});
		expect(screen.getByLabelText('popup').textContent).toBe('true:8');
		await act(() => {
			store.set('open', false);
			store.set('payload', 9);
		});
		expect(screen.getByLabelText('popup').textContent).toBe('false:9');
	});
});

type SyncState = { label: string; count: number; element: HTMLElement | null };
const syncSelectors = {
	label: (state: SyncState) => state.label,
	count: (state: SyncState) => state.count,
	element: (state: SyncState) => state.element,
};
type SyncStore = ReactStore<SyncState, { onReady?: (label: string) => void }, typeof syncSelectors>;

function SyncedRoot(props: {
	store: SyncStore;
	label: string;
	count: number;
	onReady: (label: string) => void;
	children?: OctaneNode;
}) {
	const { store, label, count, onReady, children } = props;
	store.useSyncedValues({ label, count });
	store.useContextCallback('onReady', onReady);
	const setElement = store.useStateSetter('element');
	return <div ref={setElement}>{children}</div>;
}

function SyncedChild({ store }: { store: SyncStore }) {
	const label = store.useState('label');
	const count = store.useState('count');
	const element = store.useState('element');
	useLayoutEffect(() => {
		store.context.onReady!(label);
	}, [label]);
	return <output aria-label="synced">{`${label}:${count}:${element?.tagName}` as string}</output>;
}

// @parity-case ordinary:base-ui-utils-strong-store
it('syncs props and publishes context callbacks before descendants commit', async () => {
	const store: SyncStore = new ReactStore(
		{ label: '', count: 0, element: null },
		{},
		syncSelectors,
	);
	const first = vi.fn();
	const second = vi.fn();
	const { rerender } = render(
		<SyncedRoot store={store} label="a" count={1} onReady={first}>
			<SyncedChild store={store} />
		</SyncedRoot>,
	);
	await act(() => {});
	expect(screen.getByLabelText('synced').textContent).toBe('a:1:DIV');
	expect(first).toHaveBeenCalledWith('a');
	rerender(
		<SyncedRoot store={store} label="b" count={1} onReady={second}>
			<SyncedChild store={store} />
		</SyncedRoot>,
	);
	await act(() => {});
	expect(screen.getByLabelText('synced').textContent).toBe('b:1:DIV');
	expect(second).toHaveBeenCalledWith('b');
	expect(first).not.toHaveBeenCalledWith('b');
	expect(store.state.count).toBe(1);
});
