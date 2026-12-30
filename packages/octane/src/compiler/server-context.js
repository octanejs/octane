// Shared syntax-level recognition for runtime server registration and editor call signatures.
function unwrapServerFunctionInitializer(node) {
	let current = node;
	while (
		current &&
		(current.type === 'TSAsExpression' ||
			current.type === 'TSSatisfiesExpression' ||
			current.type === 'TSNonNullExpression' ||
			current.type === 'TypeCastExpression' ||
			current.type === 'ParenthesizedExpression')
	) {
		current = current.expression;
	}
	return current;
}

/**
 * A block's functions by local name, seeing through `pooled(fn)` from
 * `octane/worker`. `pooled`, when given, collects the locals bound to a pooled
 * function, directly or through an alias.
 */
export function collectServerFunctionNodes(statements, pooled = null) {
	const functions = new Map();
	const aliases = new Map();
	const pool = importBindings(statements, 'octane/worker', 'pooled');
	for (const statement of statements) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (!declaration) continue;
		if (declaration.type === 'FunctionDeclaration' && declaration.id) {
			functions.set(declaration.id.name, declaration);
			continue;
		}
		if (declaration.type !== 'VariableDeclaration') continue;
		for (const item of declaration.declarations ?? []) {
			if (item.id?.type !== 'Identifier' || !item.init) continue;
			let init = unwrapServerFunctionInitializer(item.init);
			const wrapped = pooledFunction(init, pool);
			if (wrapped !== null) {
				pooled?.add(item.id.name);
				init = unwrapServerFunctionInitializer(wrapped);
			}
			if (init?.type === 'FunctionExpression' || init?.type === 'ArrowFunctionExpression') {
				functions.set(item.id.name, init);
			} else if (init?.type === 'Identifier') {
				aliases.set(item.id.name, init.name);
			}
		}
	}
	for (const [local, target] of aliases) {
		let name = target;
		const seen = new Set([local]);
		while (!seen.has(name)) {
			seen.add(name);
			if (pooled?.has(name)) pooled.add(local);
			const fn = functions.get(name);
			if (fn !== undefined) {
				functions.set(local, fn);
				break;
			}
			name = aliases.get(name);
			if (name === undefined) break;
		}
	}
	return functions;
}

// A block's exports may take a trusted final call context, imported as a type
// from the block kind's own entry.
const CALL_CONTEXTS = {
	server: { source: 'octane/server', typeName: 'ServerCallContext' },
	worker: { source: 'octane/worker', typeName: 'WorkerCallContext' },
	sharedWorker: { source: 'octane/worker', typeName: 'WorkerCallContext' },
};

export function callContextTypeImports(statements, kind) {
	const { source, typeName: type } = CALL_CONTEXTS[kind];
	return { kind, type, ...importBindings(statements, source, type) };
}

/** The local names and namespaces through which `statements` import `name` from `source`. */
function importBindings(statements, source, name) {
	const named = new Set();
	const namespaces = new Set();
	for (const statement of statements) {
		if (statement.type !== 'ImportDeclaration' || statement.source?.value !== source) {
			continue;
		}
		for (const specifier of statement.specifiers ?? []) {
			if (specifier.type === 'ImportNamespaceSpecifier') {
				namespaces.add(specifier.local.name);
				continue;
			}
			if (specifier.type !== 'ImportSpecifier') continue;
			const imported = specifier.imported?.name ?? specifier.imported?.value;
			if (imported === name) named.add(specifier.local.name);
		}
	}
	return { named, namespaces };
}

/** The function a `pooled(fn)` call wraps, or null for any other node. */
function pooledFunction(node, pool) {
	if (node?.type !== 'CallExpression' || node.arguments.length !== 1) return null;
	const callee = node.callee;
	const isPooled =
		callee.type === 'Identifier'
			? pool.named.has(callee.name)
			: callee.type === 'MemberExpression' &&
				!callee.computed &&
				callee.object.type === 'Identifier' &&
				pool.namespaces.has(callee.object.name) &&
				callee.property.name === 'pooled';
	return isPooled ? node.arguments[0] : null;
}

function isCallContextType(type, imports) {
	while (
		type &&
		(type.type === 'TSTypeAnnotation' ||
			type.type === 'TSParenthesizedType' ||
			type.type === 'TSOptionalType')
	) {
		type = type.typeAnnotation;
	}
	if (type?.type !== 'TSTypeReference') return false;
	const name = type.typeName;
	if (name?.type === 'Identifier') return imports.named.has(name.name);
	if (name?.type === 'TSQualifiedName') {
		return (
			name.left?.type === 'Identifier' &&
			imports.namespaces.has(name.left.name) &&
			name.right?.name === imports.type
		);
	}
	return (
		name?.type === 'MemberExpression' &&
		name.object?.type === 'Identifier' &&
		imports.namespaces.has(name.object.name) &&
		name.property?.name === imports.type
	);
}

export function callContextIndex(fn, imports, filename) {
	let contextIndex = -1;
	const params = fn.params ?? [];
	for (let index = 0; index < params.length; index++) {
		let parameter = params[index];
		if (parameter.type === 'AssignmentPattern') parameter = parameter.left;
		if (!isCallContextType(parameter.typeAnnotation, imports)) continue;
		if (index !== params.length - 1) {
			throw Object.assign(
				new Error(
					`${imports.type} must be the final parameter of a \`module ${imports.kind}\` function (${filename}).`,
				),
				{ code: `OCTANE_${imports.kind.replace(/[A-Z]/g, '_$&').toUpperCase()}_CALL_CONTEXT` },
			);
		}
		contextIndex = index;
	}
	return contextIndex;
}
