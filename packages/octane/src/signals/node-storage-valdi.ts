// Older QuickJS collectors retain a WeakMap key if its value refers back to it.
// Keep the value on the node. The weak brand prevents reads through prototypes
// or proxies and keeps arbitrary objects passed to membership checks untouched.
export class NodeMap<K extends object, V> {
	private readonly slot = Symbol();
	private readonly nodes = new WeakSet<K>();

	has(node: K): boolean {
		return this.nodes.has(node);
	}

	get(node: K): V | undefined {
		return this.nodes.has(node) ? (node as Record<symbol, V>)[this.slot] : undefined;
	}

	set(node: K, value: V): void {
		if (this.nodes.has(node)) {
			(node as Record<symbol, V>)[this.slot] = value;
		} else {
			Object.defineProperty(node, this.slot, { value, writable: true });
			this.nodes.add(node);
		}
	}
}

export const storeColdOnNode = true;
