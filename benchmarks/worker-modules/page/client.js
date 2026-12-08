/**
 * The page side: what `_$__workerCall` would do. It also adds up the page's
 * own time in `postMessage` (serializing) and in reading `event.data`
 * (deserializing, where the engine does it lazily).
 */
export function spawn(url = new URL('./host.js', import.meta.url)) {
	const started = performance.now();
	const worker = new Worker(url, { type: 'module' });
	const pending = new Map();
	const cost = { send: 0, receive: 0 };
	let nextId = 0;
	let onReady;
	const ready = new Promise((resolve) => (onReady = resolve));
	let onImported;

	worker.onmessage = (event) => {
		const before = performance.now();
		const message = event.data;
		const after = performance.now();
		if (message.type === 'ready') return onReady(performance.now() - started);
		if (message.type === 'imported') return onImported();
		cost.receive += after - before;
		const settle = pending.get(message.id);
		pending.delete(message.id);
		if (message.ok) settle.resolve(message);
		else
			settle.reject(Object.assign(new Error(message.value.message), { name: message.value.name }));
	};
	worker.onerror = (event) => {
		for (const settle of pending.values()) settle.reject(new Error(event.message));
		pending.clear();
	};

	function call(fn, args = [], { transfer = [], transferResult = false, module = 'work' } = {}) {
		const id = nextId++;
		const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
		const before = performance.now();
		worker.postMessage({ id, module, fn, args, transferResult }, transfer);
		cost.send += performance.now() - before;
		return result;
	}

	function importModule(moduleUrl) {
		const result = new Promise((resolve) => (onImported = resolve));
		worker.postMessage({ type: 'import', url: moduleUrl });
		return result;
	}

	return {
		worker,
		ready,
		cost,
		call,
		importModule,
		abort: () => worker.postMessage({ type: 'abort' }),
		terminate: () => worker.terminate(),
	};
}
