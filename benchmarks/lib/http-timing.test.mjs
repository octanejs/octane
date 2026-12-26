import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { timedGet } from './http-timing.mjs';

test('timedGet preserves UTF-8 text across response chunks', async (t) => {
	const text = 'Card 0 — text';
	const bytes = Buffer.from(text);
	const split = bytes.indexOf(Buffer.from('—')) + 1;
	const server = http.createServer((req, res) => {
		res.write(bytes.subarray(0, split));
		setTimeout(() => {
			if (req.url === '/abort') res.destroy();
			else res.end(bytes.subarray(split));
		}, 50);
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const result = await timedGet(`http://127.0.0.1:${server.address().port}`);
	let offset = 0;
	assert.ok(
		result.chunks.some(({ bytes }) => (offset += bytes) === split),
		'the fixture must split the UTF-8 sequence',
	);
	assert.equal(result.body, text);
	assert.equal(
		result.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0),
		bytes.length,
	);
	assert.equal(result.firstChunk, bytes.subarray(0, result.chunks[0].bytes).toString());
	const timingOnly = await timedGet(`http://127.0.0.1:${server.address().port}`, {
		collectBody: false,
	});
	assert.equal(timingOnly.body, '');
	assert.equal(timingOnly.firstChunk, '');
	assert.equal(
		timingOnly.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0),
		bytes.length,
	);
	await assert.rejects(
		timedGet(`http://127.0.0.1:${server.address().port}/abort`, { timeoutMs: 1000 }),
		{ code: 'ECONNRESET' },
	);
});
