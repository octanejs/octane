import { use } from 'octane';
import { createStore, type Store } from 'octane/signals/client';

export { createStore };

export type ReaderProps = { id: string; store: Store<number> };

// On a root that yields before nearly every owner, this uses up the slice, so
// the body after it reads its store in a later task.
function Filler({ id }: { id: string }) @{
	<data id={`${id}.filler`} value="filler" />
}

function InIf({ id, store }: ReaderProps) @{
	<>
		<Filler id={id} />
		@if (id !== '') {
			const value = use(store);
			<data id={id} value={value} />
		}
	</>
}

function InTry({ id, store }: ReaderProps) @{
	<>
		<Filler id={id} />
		@try {
			const value = use(store);
			<data id={id} value={value} />
		} @pending {
			<data id={id} value="pending" />
		}
	</>
}

function InFor({ id, store }: ReaderProps) @{
	<>
		<Filler id={id} />
		@for (const row of [id]; key row) {
			const value = use(store);
			<data id={row} value={value} />
		}
	</>
}

export const readers = { if: InIf, try: InTry, for: InFor };
