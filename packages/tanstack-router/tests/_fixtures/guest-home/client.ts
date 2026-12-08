import { RouterProvider } from '@octanejs/tanstack-router';
import { hydrateRoot, flushSync } from 'octane';
import { loadRouter } from './page.tsrx';

export async function run(container: HTMLElement, html: string) {
	container.innerHTML = html;
	const input = container.querySelector('input')!;
	const last = container.querySelector('li:last-child');
	const initial = container.querySelector('li')?.textContent;
	const router = await loadRouter();
	const root = hydrateRoot(
		container,
		RouterProvider,
		{ router },
		{
			signalOwner: { scopeKey: 'library' },
			onRecoverableError(error) {
				throw error;
			},
		},
	);
	const adopted = input === container.querySelector('input');
	input.value = 'Fables';
	flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })));
	const button = container.querySelector('button')!;
	const label = button.textContent;
	button.click();
	const deadline = Date.now() + 2_000;
	while (container.querySelector('li')?.textContent !== 'Fables') {
		if (Date.now() > deadline) throw new Error('The selected book never moved to the front.');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	const moved = last === container.querySelector('li');
	await router.navigate({ to: '/about' });
	const heading = container.querySelector('h1')?.textContent;
	root.unmount();
	return { adopted, initial, label, moved, heading, cleaned: container.childNodes.length === 0 };
}
