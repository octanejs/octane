import { use } from 'octane';
import { createStore, type Store } from 'octane/signals/client';

export { createStore };

export function ObjectReader({ store }: { store: Store<number> | null }) @{
	<label title={store ? String(use(store)) : 'Nothing'} />
}
