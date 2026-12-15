// Recursive shapes for the cold-process server depth tests: each level renders
// one child component until `depth` reaches 0, through a returned element, an
// @if arm, or an @for row.

export function ReturnedTree(props: { depth: number }) {
	if (props.depth === 0) return <span id="deep-leaf">{'done'}</span>;
	return <ReturnedTree depth={props.depth - 1} />;
}

export function BranchTree(props: { depth: number }) @{
	@if (props.depth === 0) {
		<span id="deep-leaf">{'done'}</span>
	} @else {
		<BranchTree depth={props.depth - 1} />
	}
}

export function ListTree(props: { depth: number }) @{
	@for (const depth of props.depth === 0 ? [] : [props.depth - 1]; key depth) {
		<ListTree depth={depth} />
	} @empty {
		<span id="deep-leaf">{'done'}</span>
	}
}
