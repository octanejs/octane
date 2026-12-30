/**
 * A thenable whose value JSON cannot carry names its own seed encoding with
 * this key: a function from the value to text that the client's seed decoder
 * (hydration/use-seeds.ts) reads back, or to `undefined` to seed the value as
 * JSON. It may throw to fail the render. Worker and server function results
 * use it.
 *
 * It is a leaf of its own, outside `runtime.server.ts`, because browser modules
 * import `server-call.ts` for its types, so that file must stay off the
 * Node-only renderer.
 */
export const HYDRATION_SEED_ENCODER = Symbol('octane.hydration-seed-encoder');
