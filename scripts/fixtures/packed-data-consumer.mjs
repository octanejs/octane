import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createDataStore } from 'octane/data';
import { createDataHandler } from 'octane/data/server';

const require = createRequire(import.meta.url);
const data = require('octane/data');
const { DataProvider, useRead } = require('octane/data/octane/server');
const { createElement, renderToReadableStream } = require('octane/server');

// A prefetch would hide a binding that consults a different copy of the store registry.
const message = data.read({
	name: 'message',
	output: { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } },
	fresh: Infinity,
});
let calls = 0;
const store = data.createDataStore({
	transport: async () => {
		calls++;
		return { ok: true, value: 'packed message' };
	},
});
try {
	const handle = store.read(message);
	const page = createElement(
		DataProvider,
		{ store },
		createElement(() => useRead(handle)),
	);
	const stream = await renderToReadableStream(page);
	assert.match(await new Response(stream).text(), /packed message/);
	assert.equal(calls, 1);
} finally {
	await store.retire();
}

assert.equal(data.createDataStore, createDataStore);
assert.equal(require('octane/data/server').createDataHandler, createDataHandler);
