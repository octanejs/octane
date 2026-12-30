import { createRoot } from 'octane';
import {
	EmptyParentNestedDrawer,
	MeasuredDrawer,
	NestedMeasuredDrawer,
} from './measured-drawer.tsrx';

declare global {
	interface Window {
		drawerLayoutErrors: string[];
	}
}

window.drawerLayoutErrors = [];
window.addEventListener('error', (event) => window.drawerLayoutErrors.push(event.message));

const params = new URLSearchParams(location.search);
createRoot(document.getElementById('root')!).render(
	params.has('nested')
		? NestedMeasuredDrawer
		: params.has('empty-parent')
			? EmptyParentNestedDrawer
			: MeasuredDrawer,
);
