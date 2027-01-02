import { createRoot } from 'octane';
import { controls, Page } from './field.tsrx';

createRoot(document.querySelector('#app')!).render(Page);
window.__typedText = controls;

declare global {
	interface Window {
		__typedText: typeof controls;
	}
}
