// A worker block's code types against its worker's global scope, and the
// page's code beside it against the DOM.
module sharedWorker {
	export function connect() {
		const scope: SharedWorkerGlobalScope = self;
		if (self instanceof SharedWorkerGlobalScope) {
			scope.onconnect = (event) => event.ports.length;
		}
		self.addEventListener('connect', (event) => event.ports[0]?.start());
		// @ts-expect-error a shared worker answers through its ports, not postMessage
		self.postMessage('ready');
		// @ts-expect-error nor has it a global postMessage
		postMessage('ready');
		// @ts-expect-error a worker has no document
		const title: string = document.title;
		// @ts-expect-error nor a window
		window.focus();
		// @ts-expect-error a dedicated worker's scope is not this one
		const dedicated: DedicatedWorkerGlobalScope = self;
		return [title, dedicated, self.name, name, location.pathname, self.Math.PI, fetch];
	}
}

module worker {
	export function report() {
		const scope: DedicatedWorkerGlobalScope = self;
		self.postMessage('ready');
		postMessage('ready', { transfer: [] });
		onmessage = (event) => event.data;
		requestAnimationFrame(() => {});
		// @ts-expect-error only a shared worker hears connections
		self.onconnect = null;
		// @ts-expect-error a worker has no document
		document.body.append('ready');
		// @ts-expect-error nor local storage
		localStorage.clear();
		return [scope.name, name, navigator.hardwareConcurrency];
	}
}

// The page keeps the DOM's globals, whose names the blocks typed apart.
export const page: [string, string, Window] = [document.title, location.href, self];
window.postMessage('ready', '*');

export function Title() @{
	<p>{document.title as string}</p>
}
