import { Activity, createRoot, useState } from 'octane';

function HiddenCounter(props: { label: string }) @{
	const [count, setCount] = useState(0);
	<div id="activity-only-body">
		<span id="activity-only-text">{`${props.label}:${count}`}</span>
		<button id="activity-only-inc" onClick={() => setCount((c) => c + 1)}>
			{'inc'}
		</button>
	</div>
}

function ActivityOnlyRoot() @{
	const [mode, setMode] = useState<'hidden' | 'visible'>('hidden');
	const [label, setLabel] = useState('v1');
	<div>
		<button
			id="activity-only-toggle"
			onClick={() => setMode((m) => (m === 'hidden' ? 'visible' : 'hidden'))}
		>
			{'toggle'}
		</button>
		<button id="activity-only-update" onClick={() => setLabel('v2')}>
			{'update'}
		</button>
		<Activity mode={mode}>
			<HiddenCounter label={label} />
		</Activity>
	</div>
}

export async function run(container: HTMLElement) {
	const root = createRoot(container);
	root.render(ActivityOnlyRoot, {});
	const body = container.querySelector<HTMLElement>('#activity-only-body')!;
	const initiallyHidden = body.style.display === 'none';
	(container.querySelector('#activity-only-update') as HTMLButtonElement).click();
	await Promise.resolve();
	const updatedWhileHidden =
		container.querySelector('#activity-only-text')!.textContent === 'v2:0' &&
		body.style.display === 'none';
	(container.querySelector('#activity-only-toggle') as HTMLButtonElement).click();
	await Promise.resolve();
	(container.querySelector('#activity-only-inc') as HTMLButtonElement).click();
	await Promise.resolve();
	const revealedText = container.querySelector('#activity-only-text')!.textContent;
	const revealedVisible = body.style.display === '';
	(container.querySelector('#activity-only-toggle') as HTMLButtonElement).click();
	await Promise.resolve();
	const rehidden = body.style.display === 'none';
	root.unmount();
	return {
		initiallyHidden,
		updatedWhileHidden,
		revealedText,
		revealedVisible,
		rehidden,
		cleaned: container.childNodes.length === 0,
	};
}
