import { formatClientError } from '../error-codes.client.generated.js';
import { createResourceCellWith, signalDeclarationSequence } from './engine.js';
import {
	declarationKey,
	Descriptor,
	descriptorKey,
	installDescriptorSameCapture,
	signalOptionsKey,
} from './facade.js';
import { runWithSignalOwner } from './owner-context.js';
import { initializeResource, query as createQueryRequest } from './requests.js';
import {
	skip,
	type QueryContext,
	type QueryLoadResult,
	type QueryOptions,
	type QuerySignal,
	type SignalOptions,
} from './types.js';

// Keep query factories out of the shared owner facade: a cold query entry must
// not make an eager signal-only entry import its producer implementation.
class QueryDescriptor<T> extends Descriptor<T, QuerySignal<T>> implements QuerySignal<T> {
	declare readonly kind: 'async';

	refetch(): void {
		this.resolve().retry();
	}

	reset(): void {
		this.resolve().retry({ pending: true });
	}

	retry(options?: { pending?: boolean }): void {
		this.resolve().retry(options);
	}
}

export function __queryAt<A, T>(
	site: string | undefined,
	select: () => A | typeof skip,
	load: (selection: A, context: QueryContext<T>) => QueryLoadResult<T>,
	options?: QueryOptions & SignalOptions,
	// Compiler-listed render values that select, load and options capture.
	captures?: readonly unknown[],
): QuerySignal<T> {
	if (typeof select !== 'function' || typeof load !== 'function') {
		throw new TypeError(formatClientError(193));
	}
	const explicit = signalOptionsKey(options);
	site ??= explicit;
	const authoredKey = descriptorKey(site, explicit);
	const key = declarationKey(
		site,
		explicit !== undefined && (site?.startsWith('g:') || site?.startsWith('i:'))
			? site.slice(0, 2) + authoredKey
			: authoredKey,
	);
	const request = (
		createQueryRequest as unknown as (
			key: string,
			load: (selection: A, context: QueryContext) => unknown,
			options?: QueryOptions,
		) => (selection: A) => import('./types.js').QueryRequest<T>
	)(key, load as unknown as (selection: A, context: QueryContext) => unknown, options);
	// A render that declares this site again may capture new values in select.
	installDescriptorSameCapture();
	const sequence = signalDeclarationSequence(site);
	return new QueryDescriptor(
		key,
		'async',
		(owner, declaring) =>
			createResourceCellWith(
				owner,
				key,
				() => {
					const selection = runWithSignalOwner(owner, select);
					return selection === skip ? skip : request(selection);
				},
				initializeResource,
				false,
				sequence,
				captures,
				declaring,
			) as QuerySignal<T>,
		site,
	);
}

export function query$<A, T>(
	select: () => A | typeof skip,
	load: (selection: A, context: QueryContext<T>) => QueryLoadResult<T>,
	options?: QueryOptions & SignalOptions,
): QuerySignal<T> {
	return __queryAt(undefined, select, load, options);
}
