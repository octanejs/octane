import { draft, setDraft } from './event-late-values-store';

type Props = { save: (value: string) => void };

let text = '';

export function Editor({ save }: Props) @{
	<div>
		<input
			onInput={(event) => {
				text = event.currentTarget.value;
			}}
		/>
		<button onClick={() => save(text)}>Save</button>
	</div>
}

export function ImportedDraft({ save }: Props) @{
	<div>
		<input onInput={(event) => setDraft(event.currentTarget.value)} />
		<button onClick={() => save(draft)}>Save</button>
	</div>
}

export function CopyAddress({ save }: Props) @{
	<div>
		<input
			onInput={(event) => {
				history.replaceState(null, '', '#' + event.currentTarget.value);
			}}
		/>
		<button onClick={() => save(location.hash)}>Copy</button>
	</div>
}

export function CopyTitle({ save }: Props) @{
	<div>
		<input
			onInput={(event) => {
				document.title = event.currentTarget.value;
			}}
		/>
		<button onClick={() => save(document.title)}>Copy</button>
	</div>
}
