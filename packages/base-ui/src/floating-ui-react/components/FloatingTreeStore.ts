import type * as React from 'octane';
import type { FloatingContext, FloatingNodeType, FloatingEvents } from '../types';
import { createEventEmitter } from '../utils/createEventEmitter';

/**
 * Stores and manages floating elements in a tree structure.
 * This is a backing store for the `FloatingTree` component.
 */
export class FloatingTreeStore {
	public readonly nodesRef: React.RefObject<Array<FloatingNodeType>> = { current: [] };

	public readonly events: FloatingEvents = createEventEmitter();

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-floating-tree]: each node's
	// floating context, by node id. `useFloating` sets it when its context changes, and a node that
	// registers later picks it up here instead of waiting for upstream's every-commit write.
	private readonly contexts = new Map<string, FloatingContext>();

	public addNode(node: FloatingNodeType) {
		const context = node.id === undefined ? undefined : this.contexts.get(node.id);
		if (context) {
			node.context = context;
		}
		this.nodesRef.current.push(node);
	}

	public setNodeContext(id: string, context: FloatingContext) {
		this.contexts.set(id, context);
		const node = this.nodesRef.current.find((n) => n.id === id);
		if (node) {
			node.context = context;
		}
		return () => {
			this.contexts.delete(id);
		};
	}

	public removeNode(node: FloatingNodeType) {
		const index = this.nodesRef.current.findIndex((n) => n === node);
		if (index !== -1) {
			this.nodesRef.current.splice(index, 1);
		}
	}
}
