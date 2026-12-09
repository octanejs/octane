import { parse } from 'devalue';
import { installSeedDecoder } from '../hydration/use-seeds.js';
import { registerResponseReader } from '../server-rpc-client.js';

export { __serverRpc, __serverRpcStream } from '../server-rpc-client.js';

/**
 * Compiler target, called once by each module with server function stubs. The
 * reader's dynamic import lives here, outside the `octane` entry, so a build
 * without server functions never sees it: single-file builds would otherwise
 * wrap the modules it shares for lazy initialization.
 * @internal
 */
export function __serverRpcPreload(): void {
	registerResponseReader(() => import('../server-rpc-response.js'));
}

/**
 * Compiler target, called once by each module with `__serverRpc` stubs. Server
 * rendering seeds those exports' results as devalue text, their wire format,
 * which hydration then reads back instead of calling the server. Streamed calls
 * carry only JSON values, so a module whose calls all stream leaves devalue out.
 * @internal
 */
export function __serverRpcSeeds(): void {
	installSeedDecoder(parse);
}
