/**
 * The worker calls the test makes. Each `.tsrx` file registers its calls here
 * when it runs, rather than exporting them, because a hot update to a file whose
 * non-component exports change propagates to its importers, and so to a reload.
 */
export const api = {} as {
	total(values: number[]): Promise<string>;
	localTotal(values: number[]): Promise<string>;
	lazy(): Promise<string>;
	fill(buffer: ArrayBuffer): Promise<ArrayBuffer>;
	greeting(name: string): Promise<string>;
	version(): Promise<string>;
};

declare global {
	interface Window {
		__moduleWorker: typeof api;
	}
}

window.__moduleWorker = api;
