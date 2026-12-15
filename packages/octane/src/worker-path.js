/**
 * Where the build plugins emit the worker that runs an app's `module worker`
 * blocks. Plain JavaScript, so the plugins and the runtime import one value.
 */
export const WORKER_HOST_PATH = '/_octane/worker.js';

/** Where they emit the shared worker that runs its `module sharedWorker` blocks. */
export const SHARED_WORKER_HOST_PATH = '/_octane/shared-worker.js';
