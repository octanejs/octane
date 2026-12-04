import type * as React from 'octane';

export function isRenderableNode(node: React.OctaneNode): boolean {
	if (node == null || typeof node === 'boolean' || node === '') {
		return false;
	}
	if (Array.isArray(node)) {
		return node.some(isRenderableNode);
	}
	return true;
}
