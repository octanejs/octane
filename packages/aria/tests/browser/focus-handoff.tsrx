'use strong';

import { createRoot, use, useState, useTransition } from 'octane';
import { FocusScope } from '@octanejs/aria';
import { Dialog } from '../../../radix/src/index';

const review = Promise.withResolvers<string>();
export const finishLoading = () => review.resolve('Finish');

function Steps({ radix, close }: { radix: boolean; close: () => void }) @{
	const [reviewing, setReviewing] = useState(false);
	const [pending, start] = useTransition();
	// A pending replacement leaves the editor mounted and can still be cancelled.
	const label = reviewing ? use(review.promise) : null;
	const cancel = (event: KeyboardEvent) => {
		if (pending && event.key === 'Escape') {
			event.preventDefault();
			setReviewing(false);
		}
	};
	const editor = (
		<button onClick={() => start(() => setReviewing(true))}>{pending ? 'Saving' : 'Save'}</button>
	);

	@if (label) {
		<FocusScope autoFocus>
			<button onClick={close}>{label as string}</button>
		</FocusScope>
	} @else if (radix) {
		<Dialog.Content
			onEscapeKeyDown={cancel}
			onCloseAutoFocus={(event: Event) => event.preventDefault()}
		>
			<Dialog.Title>Editor</Dialog.Title>
			<Dialog.Description>Review or dismiss</Dialog.Description>
			{editor}
			<button onClick={close}>Dismiss</button>
		</Dialog.Content>
	} @else {
		<FocusScope contain autoFocus>
			<div onKeyDown={cancel}>
				{editor}
				<button onClick={close}>Dismiss</button>
			</div>
		</FocusScope>
	}
}

// Keep one restore scope inside the portal for the entire workflow. Both editors
// yield from mount, so a cancelled close cannot leave a stale restore decision.
function Workflow({ radix, portal }: { radix: boolean; portal: HTMLElement }) @{
	const [open, setOpen] = useState(false);
	<Dialog.Root open={open} onOpenChange={setOpen}>
		<Dialog.Trigger>Edit</Dialog.Trigger>
		<Dialog.Portal container={portal}>
			<FocusScope restoreFocus>
				@try {
					<Steps radix={radix} close={() => setOpen(false)} />
				} @pending {
					<p>Loading</p>
				}
			</FocusScope>
		</Dialog.Portal>
	</Dialog.Root>
}

export function mount(radix: boolean) {
	createRoot(document.querySelector('main')!).render(Workflow, {
		radix,
		portal: document.querySelector('aside')!,
	});
}
