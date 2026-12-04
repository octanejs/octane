import { Toast } from '@octanejs/base-ui/toast';

/**
 * @internal
 */
export function Button() {
	const { add } = Toast.useToastManager();
	return (
		<button
			type="button"
			onClick={() => {
				add({
					title: 'title',
					description: 'description',
					actionProps: {
						id: 'action',
						children: 'action',
					},
				});
			}}
		>
			add
		</button>
	);
}

/**
 * @internal
 */
export function List() @{
	const toasts = Toast.useToastManager().toasts;
	<>
		@for (const toastItem of toasts; key toastItem.id) {
			<Toast.Root toast={toastItem} data-testid="root">
				<Toast.Title data-testid="title" />
				<Toast.Description data-testid="description" />
				<Toast.Close aria-label="close-press" />
				<Toast.Action data-testid="action" />
			</Toast.Root>
		}
	</>
}
