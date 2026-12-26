import * as octane from 'octane/compiler/volar';
import { knownAttributeSpreads } from './compiler-contract.js';
export { stylexBindingConstants } from './shared-constants.js';

/** @type {typeof octane.compileToVolarMappings} */
export function compileToVolarMappings(source, filename, options) {
	return octane.compileToVolarMappings(source, filename, withStylexSpreads(options));
}

/** @type {typeof octane.compile_to_volar_mappings} */
export function compile_to_volar_mappings(source, filename, options) {
	return octane.compile_to_volar_mappings(source, filename, withStylexSpreads(options));
}

function withStylexSpreads(options) {
	return {
		...options,
		knownAttributeSpreads: [...knownAttributeSpreads, ...(options?.knownAttributeSpreads ?? [])],
	};
}
