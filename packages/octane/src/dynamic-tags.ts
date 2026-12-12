import type { DOMAttributes } from './strong.js';

// Legal element tag name (React's VALID_TAG_REGEX): letters first, then
// letters/digits/`:`/`.`/`-`/`_`. Anything else could open/close markup.
export const VALID_TAG_NAME = /^[a-zA-Z][a-zA-Z0-9:._-]*$/;

/** @internal Check the evaluated JSX tag before it can select the host renderer. */
export function checkDynamicTag<T>(value: T): T {
	if (typeof value === 'string') {
		throw new TypeError('Dynamic JSX tags cannot be strings here. Use a component or tag`name`.');
	}
	return value;
}

// TypeScript does not infer a tagged template's text as a literal type.
export type LiteralTagProps = DOMAttributes<Element> & Record<string, unknown>;

export function createLiteralTag<D>(
	parts: TemplateStringsArray,
	createElement: (name: string, props: LiteralTagProps) => D,
) {
	const name = parts?.[0];
	if (
		!Array.isArray(parts) ||
		!Object.isFrozen(parts) ||
		parts.length !== 1 ||
		!Array.isArray(parts.raw) ||
		!Object.isFrozen(parts.raw) ||
		parts.raw.length !== 1 ||
		parts.raw[0] !== name ||
		typeof name !== 'string' ||
		!VALID_TAG_NAME.test(name)
	) {
		throw new TypeError(
			'tag requires a valid tag name in a template literal without substitutions.',
		);
	}
	return (props: LiteralTagProps) => createElement(name, props);
}
