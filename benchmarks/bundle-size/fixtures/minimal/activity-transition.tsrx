import { Activity, createRoot, startTransition, useState } from 'octane';

function HiddenRows(props: { label: string; items: number[] }) @{
	@for (const id of props.items; key id) {
		<li>{`${props.label}:${id}`}</li>
	}
}

function ActivityTransitionRoot() @{
	const [mode, setMode] = useState<'hidden' | 'visible'>('hidden');
	const [label, setLabel] = useState('v1');
	const items = label === 'v1' ? [0] : [0, 1, 2];
	<div>
		<button id="activity-tx-update" onClick={() => startTransition(() => setLabel('v2'))}>
			{'update'}
		</button>
		<button id="activity-tx-reveal" onClick={() => startTransition(() => setMode('visible'))}>
			{'reveal'}
		</button>
		<ul id="activity-tx-list">
			<Activity mode={mode}>
				<HiddenRows label={label} items={items} />
			</Activity>
		</ul>
	</div>
}

async function waitFor(predicate: () => boolean) {
	const deadline = performance.now() + 2_000;
	while (!predicate()) {
		if (performance.now() >= deadline) throw new Error('Timed out waiting for transition');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

export async function run(container: HTMLElement) {
	const root = createRoot(container);
	root.render(ActivityTransitionRoot, {});
	const initialRows = Array.from(container.querySelectorAll<HTMLElement>('#activity-tx-list li'));
	const initiallyHidden = initialRows.length === 1 && initialRows[0]!.style.display === 'none';

	(container.querySelector('#activity-tx-update') as HTMLButtonElement).click();
	await waitFor(() => container.querySelectorAll('#activity-tx-list li').length === 3);
	const updatedRows = Array.from(container.querySelectorAll<HTMLElement>('#activity-tx-list li'));
	const updatedHidden = updatedRows.every((r) => r.style.display === 'none');

	(container.querySelector('#activity-tx-reveal') as HTMLButtonElement).click();
	await waitFor(() => {
		const rows = Array.from(container.querySelectorAll<HTMLElement>('#activity-tx-list li'));
		return rows.length === 3 && rows.every((r) => r.style.display === '');
	});
	const revealedText = container.querySelector('#activity-tx-list li:last-child')!.textContent;

	root.unmount();
	return {
		initiallyHidden,
		updatedHidden,
		revealedText,
		cleaned: container.childNodes.length === 0,
	};
}
