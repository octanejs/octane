/**
 * Where the build plugins emit an app's data worker, under its base path. The
 * path never changes between deploys, so every tab constructs the same
 * SharedWorker and shares its owner. Plain JavaScript, so the plugins import
 * it, and the data runtime checks its default against it.
 */
export const DATA_WORKER_PATH = '/_octane/data-worker.js';
