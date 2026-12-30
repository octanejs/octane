import type { SharedWorkerGlobalScope, WorkerGlobal } from 'octane/worker';
import { page, Title } from './scopes.tsrx';

export { page, Title };

// A block's `self` is its scope, and a page global it lacks is no value of the
// page's type.
export const scope: SharedWorkerGlobalScope = {} as WorkerGlobal<'sharedWorker', 'self'>;
// @ts-expect-error a worker has no document
export const document: Document = {} as WorkerGlobal<'sharedWorker', 'document'>;
