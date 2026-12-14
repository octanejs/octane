import { createStore, use, type Store } from 'octane';
import { use as useServer } from 'octane/server';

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

const greet = createStore<() => string>(() => 'hello');
const message: string = use(greet)();
greet.update(() => 'hi');
