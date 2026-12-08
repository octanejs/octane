type Exports = Record<string, (...args: unknown[]) => unknown>;

/** Answers `{ id, url, fn, args }` calls with the exports `load(url)` resolves to. */
export function serve(load: (url: string) => Promise<Exports>): void {
	self.onmessage = async (event: MessageEvent) => {
		const { id, url, fn, args } = event.data;
		try {
			const value = await (await load(url))[fn](...args);
			self.postMessage({ id, ok: true, value });
		} catch (error) {
			self.postMessage({ id, ok: false, value: String(error) });
		}
	};
}
