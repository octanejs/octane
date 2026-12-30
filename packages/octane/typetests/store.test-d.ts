import { use } from 'octane';
import { createStore, type Store } from 'octane/signals/client';
import { createStore as createServerStore } from 'octane/signals/server';
import { use as useServer } from 'octane/server';
import { use as useNative } from 'octane/universal/native';
import {
	createStore as createNativeStore,
	type Store as NativeStore,
} from 'octane/signals/universal';

const serverStore = createServerStore('A');
serverStore.set('B');
const serverSelected: string = useServer(serverStore);
const selected = createStore('A');
selected.set('B');
// @ts-expect-error A replacement does not take a completion callback.
selected.set('C', () => {});
// @ts-expect-error Stores replace their value; they do not accept state updaters.
selected.set((value: string) => value + '!');
// @ts-expect-error The old write method is no longer public.
selected.update('B');
// @ts-expect-error Stores no longer take a reducer.
createStore(0, (value: number, delta: number) => value + delta);

const counter: Store<number> = createStore(0);
const total: number = use(counter);
const serverTotal: number = useServer(counter);
const nativeTotal: number = useNative(counter);
const nativeStore: NativeStore<number> = createNativeStore(1);
const domTotal: number = use(nativeStore);
const promised: Promise<number> = useNative(createNativeStore(Promise.resolve(1)));
counter.set(2);
// @ts-expect-error The replacement must match the stored value.
counter.set('2');
// @ts-expect-error A store's state type survives use().
const wrong: string = use(counter);
// @ts-expect-error A store cannot be forged with a structurally similar set method.
use({ set: (value: string) => {} });

const narrow = createStore<'a' | 'b'>('a');
// @ts-expect-error Widening a writable store would allow invalid replacements.
const writable: Store<string> = narrow;
const reader: Store<string, never> = narrow;
const widened: string = use(reader);
// @ts-expect-error A read-only consumer cannot write a value.
reader.set('other');

const greet = createStore<() => string>(() => 'hello');
const message: string = use(greet)();
greet.set(() => 'hi');
