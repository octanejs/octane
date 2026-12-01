'use strong';
// octane/router/boundary: the per-route `@try` a route gets when it declares
// `pending`, `catch` or `notFound`. A separate entry, passed to the router as
// `createRouter({ boundary: RouteBoundary })`, so an app with no route
// boundaries ships no boundary runtime. Ships as source, like components.tsrx.
import type { ComponentBody } from 'octane';
import 'octane/signals';
import { MatchBody } from './components.tsrx';
import type { Match } from './index.ts';

const NOT_FOUND = Symbol.for('octane.router.notFound');
const isNotFound = (value: unknown): value is { data?: unknown } =>
	typeof value === 'object' && value !== null && NOT_FOUND in value;

/** A route's `catch` arm: `notFound()` renders the route's `notFound`, anything else `catch`. */
function MatchCatch(props: { match: Match; error: unknown; reset: () => void }) @{
	const options = props.match.route.options;
	const missing = isNotFound(props.error);
	const Missing = (missing ? options.notFound : undefined) as
		ComponentBody<{ data?: unknown }> | undefined;
	const Failed = missing ? undefined : options.catch;
	// Plain typeof guards prove each tag is a component, as in MatchBody.
	@if (typeof Missing === 'function') {
		<Missing data={(props.error as { data?: unknown }).data} />
	} @else if (typeof Failed === 'function') {
		<Failed error={props.error} reset={props.reset} />
	} @else {
		throw props.error;
	}
}

/** Wraps one match in the `@try` its route's `pending`, `catch` and `notFound` describe. */
export function RouteBoundary(props: { match: Match }) @{
	const match = props.match;
	const options = match.route.options;
	const Pending = options.pending;
	const catches = options.catch !== undefined || options.notFound !== undefined;
	@if (typeof Pending === 'function' && catches) {
		@try {
			<MatchBody match={match} />
		} @pending {
			<Pending />
		} @catch (error, reset) {
			<MatchCatch match={match} error={error} reset={reset} />
		}
	} @else if (typeof Pending === 'function') {
		@try {
			<MatchBody match={match} />
		} @pending {
			<Pending />
		}
	} @else {
		@try {
			<MatchBody match={match} />
		} @catch (error, reset) {
			<MatchCatch match={match} error={error} reset={reset} />
		}
	}
}
