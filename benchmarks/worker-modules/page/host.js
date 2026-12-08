/**
 * The worker host: what the generated worker entry would do. It answers
 * `[id, module, fn, args]` calls, loads a module on its first call, and keeps
 * the protocol to one message each way.
 */
import * as work from './work.js';

const modules = new Map([['work', work]]);
let abortRequested = false;

self.onmessage = async (event) => {
	const message = event.data;
	if (message.type === 'abort') {
		// Only reaches the worker once a running call yields.
		abortRequested = true;
		return;
	}
	if (message.type === 'import') {
		await import(message.url);
		self.postMessage({ type: 'imported' });
		return;
	}
	const { id, module, fn, args, transferResult } = message;
	try {
		const exports = modules.get(module) ?? (await import(module));
		abortRequested = false;
		const value = await exports[fn](...args);
		const reply = { id, ok: true, value, abortSeen: abortRequested };
		self.postMessage(reply, transferResult ? [value] : []);
	} catch (error) {
		self.postMessage({ id, ok: false, value: { name: error.name, message: error.message } });
	}
};
self.postMessage({ type: 'ready' });
