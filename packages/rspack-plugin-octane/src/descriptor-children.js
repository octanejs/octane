import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import {
	cleanModuleId,
	findComponentContracts,
	findDescriptorChildrenImports,
	reexportedContract,
} from 'octane/compiler/bundler';

/**
 * A loader runs before Rspack publishes outgoing module-graph edges. Resolve
 * each JSX import with its ESM resolver, then prove the named export from the
 * resolved authored source: whether it keeps its children as descriptors, and
 * which props its members supply. Every file in the proof becomes a loader
 * dependency so changing a marker or any barrel invalidates its compiled
 * consumers.
 */
export async function loadDescriptorChildrenImports(context, source, id) {
	if (typeof context.getResolve !== 'function' || !/<\s*[A-Z_$]/.test(source)) return null;
	const imports = findDescriptorChildrenImports(source, id).filter(
		(candidate) => candidate.local !== undefined && candidate.request !== 'octane',
	);
	if (imports.length === 0) return null;
	const resolver = context.getResolve({ dependencyType: 'esm' });
	const analyses = new Map();
	const classifications = new Map();
	const proven = new Map();

	async function analyze(resolvedId) {
		const filename = cleanModuleId(resolvedId);
		if (!isAbsolute(filename) || !/\.(?:[cm]?[jt]sx?|tsrx)$/.test(filename)) return null;
		let analysis = analyses.get(filename);
		if (analysis === undefined) {
			context.addDependency?.(filename);
			analysis = readFile(filename, 'utf8')
				.then((code) => {
					// An ordinary source with neither a marker's name nor an
					// import/re-export pair cannot prove any binding. Keep that
					// common case out of the parser entirely.
					return /descriptorChildren|propSlot/.test(code) ||
						(code.includes('export') && code.includes('from'))
						? findComponentContracts(code, filename)
						: null;
				})
				.catch((error) => {
					if (error?.code === 'ENOENT') context.addMissingDependency?.(filename);
					return null;
				});
			analyses.set(filename, analysis);
		}
		return analysis;
	}

	async function resolveImport(request, importer) {
		try {
			return await resolver(dirname(cleanModuleId(importer)), request);
		} catch {
			// Let Rspack's module factory report unresolved imports with its own
			// issuer trace; no export can be proven from a missing dependency.
			return null;
		}
	}

	async function contractOf(resolvedId, imported, ancestors = new Set()) {
		const key = `${resolvedId}\0${imported}`;
		if (ancestors.has(key)) return null;
		let classification = ancestors.size === 0 ? classifications.get(key) : undefined;
		if (classification === undefined) {
			classification = (async () => {
				const analysis = await analyze(resolvedId);
				if (analysis === null) return null;
				const declared = analysis.contracts.get(imported);
				if (declared !== undefined) return declared;
				const nextAncestors = new Set(ancestors);
				nextAncestors.add(key);
				for (const candidate of analysis.reexports) {
					if (candidate.exported !== imported) continue;
					const target = await resolveImport(candidate.request, resolvedId);
					const read = typeof target === 'string' && target !== resolvedId;
					const contract = reexportedContract(
						read ? await contractOf(target, candidate.imported, nextAncestors) : null,
						candidate,
					);
					if (contract !== null) return contract;
				}
				return null;
			})();
			// A result inside a cycle can depend on the starting point. Only root
			// classifications are safe to share across independent import paths.
			if (ancestors.size === 0) classifications.set(key, classification);
		}
		return classification;
	}

	const byRequest = new Map();
	for (const candidate of imports) {
		const values = byRequest.get(candidate.request) ?? [];
		values.push(candidate);
		byRequest.set(candidate.request, values);
	}
	await Promise.all(
		[...byRequest].map(async ([request, candidates]) => {
			const target = await resolveImport(request, id);
			if (typeof target !== 'string' || target === id) return;
			await Promise.all(
				candidates.map(async ({ imported }) => {
					const contract = await contractOf(target, imported);
					if (contract !== null) proven.set(`${request}\0${imported}`, contract);
				}),
			);
		}),
	);
	if (proven.size === 0) return null;
	const contractFor = (request, imported) => proven.get(`${request}\0${imported}`);
	return {
		isDescriptorChildrenImport: (request, imported) =>
			contractFor(request, imported)?.descriptorChildren === true,
		propSlotsForImport: (request, imported) => contractFor(request, imported)?.propSlots,
	};
}
