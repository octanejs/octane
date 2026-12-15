import { use } from 'octane';
import { createStore, type Store } from 'octane/signals/client';
import { createStore as createServerStore } from 'octane/signals/server';
import { use as useServer } from 'octane/server';

const serverSelected: string = useServer(createServerStore('A'));
const selected = createStore('A');
selected.update('B');
// @ts-expect-error A plain store replaces its value, it does not accept state updaters.
selected.update((value: string) => value + '!');

const counter = createStore(0, (value, action: { increment: number }) => value + action.increment);
const typed: Store<number, { increment: number }> = counter;
const total: number = use(counter);
const serverTotal: number = useServer(typed);
counter.update({ increment: 5 });
// @ts-expect-error The action is distinct from the state.
counter.update(2);
// @ts-expect-error A store's state type survives use().
const wrong: string = use(counter);
// @ts-expect-error A store cannot be forged with a structurally similar update method.
use({ update: (value: string) => {} });

const reader: Store<string, never> = createStore<'a' | 'b'>('a');
const widened: string = use(reader);
// @ts-expect-error A read-only consumer cannot write a value.
reader.update('other');

const greet = createStore<() => string>(() => 'hello');
const message: string = use(greet)();
greet.update(() => 'hi');
