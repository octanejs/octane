/**
 * Search params as structured values (RFC #3001 section 2.1), the way TanStack
 * Router encodes them: a value that is not a plain string is JSON, and a string
 * that would read back as JSON is quoted, so every value round-trips.
 */
export type SearchRecord = Readonly<Record<string, unknown>>;

// Avoid a syntax error for ordinary text. JSON.parse still decides validity.
const JSON_START = /^\s*(?:[-0-9"{\[]|true|false|null)/;

function tryParseJSON(value: string): unknown {
	if (JSON_START.test(value)) {
		try {
			return JSON.parse(value);
		} catch {}
	}
	return undefined;
}

export function parseSearch(searchStr: string): SearchRecord {
	const out: Record<string, unknown> = {};
	for (const [key, raw] of new URLSearchParams(searchStr)) {
		const value = tryParseJSON(raw);
		out[key] = value === undefined ? raw : value;
	}
	return out;
}

export function stringifySearch(search: SearchRecord): string {
	const params = new URLSearchParams();
	for (const key of Object.keys(search)) {
		const value = search[key];
		if (value === undefined) continue;
		const plain = typeof value === 'string' && tryParseJSON(value) === undefined;
		params.set(key, plain ? value : JSON.stringify(value));
	}
	const str = params.toString();
	return str ? '?' + str : '';
}

/**
 * Returns `prev` wherever `next` is deeply equal to it, so an unchanged search
 * object, or an unchanged part of one, keeps its identity across navigations.
 */
export function replaceEqualDeep<T>(prev: unknown, next: T): T {
	if (prev === next) return prev as T;
	const prevArray = Array.isArray(prev);
	if (prevArray !== Array.isArray(next)) return next;
	if (!isPlain(prev) && !prevArray) return next;
	if (!isPlain(next) && !prevArray) return next;
	const p = prev as Record<string, unknown>;
	const n = next as Record<string, unknown>;
	const keys = Object.keys(n);
	const copy = (prevArray ? [] : {}) as Record<string, unknown>;
	let same = keys.length === Object.keys(p).length;
	for (const key of keys) {
		const value = replaceEqualDeep(p[key], n[key]);
		copy[key] = value;
		if (value !== p[key] || !(key in p)) same = false;
	}
	return (same ? prev : copy) as T;
}

function isPlain(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object') return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** A Standard Schema v1 validator, such as a valibot, zod or arktype schema. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
	readonly '~standard': {
		readonly version: 1;
		readonly vendor: string;
		readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
		readonly types?: { readonly input: Input; readonly output: Output } | undefined;
	};
}

type StandardResult<Output> =
	| { readonly value: Output; readonly issues?: undefined }
	| { readonly issues: readonly { readonly message: string }[] };

/** A route's `search` option: a Standard Schema, or a function that validates the raw record. */
export type SearchValidator<T> = StandardSchemaV1<unknown, T> | ((search: SearchRecord) => T);

/** Thrown, and routed to the route's `catch` arm, when search params fail validation. */
export class SearchParamError extends Error {
	readonly issues: readonly { readonly message: string }[];
	constructor(routeId: string, issues: readonly { readonly message: string }[]) {
		super(
			`octane/router: invalid search params for ${routeId}: ${issues.map((i) => i.message).join('; ')}`,
		);
		this.name = 'SearchParamError';
		this.issues = issues;
	}
}

export function validateSearch<T>(
	routeId: string,
	validator: SearchValidator<T>,
	search: SearchRecord,
): T {
	if (typeof validator === 'function') return validator(search);
	const result = validator['~standard'].validate(search);
	if (result instanceof Promise)
		throw new TypeError(
			`octane/router: the search schema of ${routeId} must validate synchronously`,
		);
	if (result.issues) throw new SearchParamError(routeId, result.issues);
	return result.value;
}
