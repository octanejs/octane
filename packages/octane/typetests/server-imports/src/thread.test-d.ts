import { getThread, rename } from './routes/thread.tsrx?server';
import * as thread from './routes/thread.tsrx?server';

// A `?server` import has the block's own signatures.
const loaded: Promise<{ id: string; title: string }> = getThread('t1');
const viaNamespace: Promise<{ id: string; title: string }> = thread.getThread('t2');
// The trusted final context is the server's: the caller passes call options.
const renamed: Promise<string> = rename('Draft', { signal: new AbortController().signal });
export { loaded, renamed, viaNamespace };

// @ts-expect-error the id is a string
getThread(1);

rename('Draft', {
	// @ts-expect-error the caller cannot supply the server's request
	request: new Request('https://example.test'),
});

// @ts-expect-error the import holds only the block's exports, not the component
export { Thread } from './routes/thread.tsrx?server';
