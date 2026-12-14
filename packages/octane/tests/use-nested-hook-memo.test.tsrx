import { expect, it, onTestFinished, vi } from 'vitest';
import { createContext, use, use as read, useContext, useId, useState } from 'octane';
import { createStore, type Store } from 'octane/signals/client';
import { act, mount } from './_helpers';

interface Props {
	store: Store<string>;
	fetchUser: (id: string) => Promise<string>;
	load: (options: object, query: { key: string }) => Promise<string>;
}

function Reader({ fetchUser, load, store }: Props) @{
	const user = use(fetchUser(useId()));
	const value = use(load({}, { key: read(store) }));
	<output>{user + value}</output>
}

function App(props: Props) @{
	@try {
		<Reader {...props} />
	} @pending {
		<p>loading</p>
	}
}

it('starts independent requests together and reuses them until a nested hook value changes', async () => {
	const store = createStore('A');
	const fetchUser = vi.fn(async (id: string) => id);
	const load = vi.fn(async (_options: object, query: { key: string }) => query.key);
	const view = mount(App, { fetchUser, load, store });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('loading');
	expect(fetchUser).toHaveBeenCalledTimes(1);
	expect(load.mock.calls).toEqual([[{}, { key: 'A' }]]);
	await act(() => {});
	const id = fetchUser.mock.calls[0]![0];
	expect(view.container.textContent).toBe(id + 'A');

	await act(() => store.update('B'));
	expect(view.container.textContent).toBe(id + 'B');
	expect(fetchUser).toHaveBeenCalledTimes(1);
	expect(load.mock.calls).toEqual([
		[{}, { key: 'A' }],
		[{}, { key: 'B' }],
	]);
});

const UserCtx = createContext({ id: 'default' });

function User({ fetchUser }: Pick<Props, 'fetchUser'>) @{
	const [tick, setTick] = useState(0);
	const user = use(fetchUser(useContext(UserCtx).id));
	<button onClick={() => setTick(tick + 1)}>{user + tick}</button>
}

function Profile({ id, fetchUser }: { id: string; fetchUser: Props['fetchUser'] }) @{
	<UserCtx value={{ id }}>
		@try {
			<User fetchUser={fetchUser} />
		} @pending {
			<p>loading</p>
		}
	</UserCtx>
}

it('keeps a request across local updates and refetches for a new context id', async () => {
	const fetchUser = vi.fn(async (id: string) => id);
	const view = mount(Profile, { id: 'A', fetchUser });
	onTestFinished(view.unmount);
	await act(() => {});
	view.click('button');
	expect(view.container.textContent).toBe('A1');
	expect(fetchUser.mock.calls).toEqual([['A']]);

	await act(() => view.root.render(Profile, { id: 'B', fetchUser }));
	expect(view.container.textContent).toBe('B1');
	expect(fetchUser.mock.calls).toEqual([['A'], ['B']]);
});
