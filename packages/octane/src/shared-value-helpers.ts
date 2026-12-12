/** Pure element-value operations shared without coupling renderer runtime graphs. */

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

// Script data keeps HTML character references literally. Only opening and
// closing script tokens need escaping before a whole body enters HTML.
const INLINE_SCRIPT_TOKEN = /(<\/|<)(s)(cript)/gi;

export function escapeInlineScriptContent(value: string): string {
	return value.replace(
		INLINE_SCRIPT_TOKEN,
		(_match, prefix: string, s: string, suffix: string) =>
			`${prefix}${s === 's' ? '\\u0073' : '\\u0053'}${suffix}`,
	);
}

export function parsedInlineScriptContent(value: string): string {
	return escapeInlineScriptContent(value).replace(/\r\n?|\u0000/g, (match) =>
		match === '\u0000' ? '\uFFFD' : '\n',
	);
}

/** Apply component defaults to a newly allocated public element props object. */
export function applyElementDefaultProps(type: any, props: any): void {
	const defaults = type?.defaultProps;
	if (defaults == null) return;
	for (const name in defaults) {
		if (props[name] === undefined) props[name] = defaults[name];
	}
}

/** Resolve live lazy-component defaults without mutating or needlessly cloning props. */
export function resolveLazyDefaultProps(component: any, props: any): any {
	const defaults = component.defaultProps;
	if (defaults == null || typeof defaults !== 'object') return props;
	let resolved = props;
	for (const key of Object.keys(defaults)) {
		if (props == null || props[key] === undefined) {
			if (resolved === props) resolved = props == null ? {} : { ...props };
			resolved[key] = defaults[key];
		}
	}
	return resolved;
}

function escapeElementKey(key: string): string {
	return '$' + key.replace(/[=:]/g, (match) => (match === '=' ? '=0' : '=2'));
}

/** Preserve React-compatible slash escaping for flattened mapped children. */
export function escapeMappedElementKey(key: string): string {
	return key.replace(/\/+/g, '$&/');
}

/** Preserve explicit escaped child keys and implicit base-36 positional keys. */
export function childElementKey(child: any, index: number): string {
	return child != null && typeof child === 'object' && child.key != null
		? escapeElementKey('' + child.key)
		: index.toString(36);
}

/** React accepts iterable objects but ignores functions with attached iterators. */
export function childrenIterator(children: any): (() => Iterator<any>) | null {
	if (children == null || typeof children !== 'object') return null;
	const iterator =
		(typeof Symbol === 'function' && (children as any)[Symbol.iterator]) ||
		(children as any)['@@iterator'];
	return typeof iterator === 'function' ? iterator : null;
}

/**
 * The text one renderable `<textarea>` child contributes to its default value.
 * Textarea content is RCDATA: the HTML parser keeps markup and comments inside
 * it as literal text, so neither renderer can place an element or a hydration
 * marker there. Strings and numbers render, the empty values (null, undefined,
 * booleans) render nothing, and arrays or iterables concatenate their items.
 * Any other value goes to `reject`, which throws the renderer's own error.
 */
export function textareaChildText(value: unknown, reject: (child: unknown) => never): string {
	if (value == null || typeof value === 'boolean') return '';
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'bigint') return '' + value;
	let items: Iterable<unknown>;
	if (Array.isArray(value)) items = value;
	else {
		const iterator = childrenIterator(value);
		if (iterator === null) return reject(value);
		items = { [Symbol.iterator]: () => iterator.call(value) };
	}
	let text = '';
	for (const item of items) text += textareaChildText(item, reject);
	return text;
}

/** Name a non-text `<textarea>` child for its error message. */
export function describeTextareaChild(
	value: unknown,
	isElement: (value: unknown) => boolean,
): string {
	return isElement(value)
		? 'an element'
		: typeof value === 'object'
			? 'an object'
			: 'a ' + typeof value;
}
