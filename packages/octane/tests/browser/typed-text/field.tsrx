import { createDataStore, entity, receive, view, write, type StandardSchema } from 'octane/data';
import { DataProvider, useDataStore, useRead } from 'octane/data/octane';

interface NoteRow {
	id: string;
	title: string;
}

const row: StandardSchema<NoteRow> = {
	'~standard': {
		version: 1,
		vendor: 'test',
		validate: (value) => ({ value: value as NoteRow }),
	},
};
const Note = entity('note', row);
const notes = view({ name: 'notes', of: Note, order: [['id', 'asc']], limit: 5, fresh: Infinity });
const rename = write({ name: 'rename', input: row, output: Note.one, patches: Note });

type Step = 'arrive' | 'reply' | 'load';
const waiting: Record<Step, Array<() => void>> = { arrive: [], reply: [], load: [] };
const wait = (step: Step) => new Promise<void>((go) => waiting[step].push(go));
const pause = () => new Promise((go) => setTimeout(go, 5));

let saved: NoteRow = { id: 'n1', title: '' };
let holding = false;
const store = createDataStore({
	transport: async (request) => {
		const writes = request.kind === 'write';
		if (writes) {
			await wait('arrive');
			saved = request.input as NoteRow;
		}
		const value = writes ? saved : [saved];
		if (holding) await wait(writes ? 'reply' : 'load');
		return { ok: true, value };
	},
});

export const controls = {
	/** Hold every reply from now on. */
	hold: () => void (holding = true),
	/** Let the oldest write arrive at the server, or the oldest reply arrive here. */
	async let(step: Step): Promise<void> {
		while (!waiting[step].length) await pause();
		waiting[step].shift()!();
		await pause();
		await pause();
	},
	load: () => store.invalidate(['note']),
	/** The feed brings a row the server had. */
	feed: (title: string) => receive(store, [{ put: Note, value: { id: 'n1', title } }]),
	saved: () => saved.title,
};

function Title() @{
	const store = useDataStore();
	const [note] = useRead(store.read(notes));
	<input
		aria-label="Title"
		value={note.title}
		onInput={(event) => {
			void store.write(rename, { id: note.id, title: event.currentTarget.value });
		}}
	/>
}

export function Page() @{
	<DataProvider store={store}>
		@try {
			<Title />
		} @pending {
			<p>Loading</p>
		}
	</DataProvider>
}
