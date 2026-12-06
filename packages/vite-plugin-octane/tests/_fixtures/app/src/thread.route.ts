// A shared route module: it calls the component file's `module server` block
// without loading the component.
import { lazyThread } from './thread.tsrx?server';

export function loadThread(id: string) {
	return lazyThread(id);
}
