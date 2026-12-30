// The app's data worker, for builds that serve the shared blocks from it too.
// As a data owner does, it answers every message on each port it hears, so a
// tab's shared calls reach their blocks only on ports claimed before it hears
// them.
self.addEventListener('connect', (event) => {
	const [port] = (event as MessageEvent).ports;
	port!.addEventListener('message', () => port!.postMessage({ t: 'retired' }));
	port!.start();
});

export {};
