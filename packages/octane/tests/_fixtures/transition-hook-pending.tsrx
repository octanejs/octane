import { useState, useTransition } from 'octane';

export type Start = (fn: () => void | Promise<unknown>) => void;

export function PendingPair(props: { bind: (first: Start, second: Start) => void }) @{
	const [first, startFirst] = useTransition();
	const [second, startSecond] = useTransition();
	props.bind(startFirst, startSecond);
	<span>{String(first) + ':' + String(second)}</span>
}

function Dialog(props: { bind: (start: Start) => void }) @{
	const [, start] = useTransition();
	props.bind(start);
	<dialog>Save?</dialog>
}

export function PageWithDialog(props: {
	bindStart: (start: Start) => void;
	bind: (setOpen: (open: boolean) => void, setResult: (result: string) => void) => void;
}) @{
	const [open, setOpen] = useState(true);
	const [result, setResult] = useState('none');
	const [pending] = useTransition();
	props.bind(setOpen, setResult);
	<main>
		@if (open) {
			<Dialog bind={props.bindStart} />
		}
		<p>{result + ':' + String(pending)}</p>
	</main>
}
