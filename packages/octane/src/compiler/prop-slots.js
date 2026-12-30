/**
 * Prop slots: a member component whose attributes are one prop of its parent.
 *
 *   const ActionItem = Object.assign(Root, { Input: propSlot(Root, 'input') });
 *
 *   <ActionItem action={action}><ActionItem.Input message={id} /></ActionItem>
 *   // compiles as
 *   <ActionItem action={action} input={{ message: id }}></ActionItem>
 *
 * The component opts in where it is declared, so a member that only happens to
 * be called `Input` stays an ordinary child. This module recognizes those
 * declarations for the compiler, which lowers the call sites (lowerPropSlots in
 * compile.js), and for the bundlers, which carry them to importing modules.
 */

import { builders as b } from '@tsrx/core';
import { unwrapTsExpr } from './descriptor-lowering.js';

/**
 * Reads a module's prop slots. `components` maps a module binding to its slots
 * and to the import it extends, and `assigned` reads those of an
 * `Object.assign(Root, { … })` expression. Slots are a Map from member name to
 * the prop it supplies, or to null for an ordinary member that replaces a slot.
 */
function readPropSlots(ast, propSlotsForImport) {
	/** @type {Map<string, { slots: Map<string, string | null>, base?: { request: string, imported: string } }>} */
	const components = new Map();
	const markers = new Set();
	for (const statement of ast.body) {
		if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
		const request = statement.source.value;
		for (const { type, importKind, imported, local } of statement.specifiers) {
			if (importKind === 'type' || type === 'ImportNamespaceSpecifier') continue;
			const name =
				type === 'ImportDefaultSpecifier' ? 'default' : (imported.name ?? imported.value);
			if (request === 'octane' && name === 'propSlot') markers.add(local.name);
			components.set(local.name, {
				slots: new Map(propSlotsForImport?.(request, name)),
				base: { request, imported: name },
			});
		}
	}

	// The prop of each `const Input = propSlot(Root, 'input')`.
	const members = new Map();
	const propOf = (expression) => {
		const value = unwrapTsExpr(expression);
		if (value?.type === 'Identifier') return members.get(value.name) ?? null;
		if (value?.type !== 'CallExpression' || !markers.has(value.callee.name)) return null;
		const prop = unwrapTsExpr(value.arguments[1])?.value;
		return typeof prop === 'string' ? prop : null;
	};
	const extend = (name, added) => {
		const component = components.get(name);
		return { base: component?.base, slots: new Map([...(component?.slots ?? []), ...added]) };
	};
	const assigned = (expression) => {
		const call = unwrapTsExpr(expression);
		if (
			call?.type !== 'CallExpression' ||
			call.callee.object?.name !== 'Object' ||
			call.callee.property.name !== 'assign'
		)
			return undefined;
		const [target, ...sources] = call.arguments.map(unwrapTsExpr);
		// `Object.assign` returns its target, with the slots it already had.
		return extend(
			target?.name,
			sources
				.flatMap((source) => source.properties ?? [])
				.filter(({ key, computed }) => key !== undefined && !computed)
				.map(({ key, value }) => [key.name ?? key.value, propOf(value)]),
		);
	};

	for (const statement of ast.body) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
			for (const { id, init } of declaration.declarations) {
				if (id.type !== 'Identifier') continue;
				const prop = propOf(init);
				if (prop !== null) members.set(id.name, prop);
				const component = assigned(init);
				if (component !== undefined) components.set(id.name, component);
			}
		} else if (statement.expression?.type === 'AssignmentExpression') {
			// `ActionItem.Input = propSlot(ActionItem, 'input')`
			const { left, right } = statement.expression;
			if (left.object?.type === 'Identifier' && !left.computed) {
				const { name } = left.object;
				components.set(name, extend(name, [[left.property.name, propOf(right)]]));
			}
		}
	}
	return { components, assigned };
}

/** `slots` without its ordinary members, or undefined when none is left. */
function definedSlots(slots) {
	const defined = new Map([...slots].filter(([, prop]) => prop !== null));
	return defined.size === 0 ? undefined : defined;
}

/** The object-literal member a JSX attribute supplies; the caller gives it an origin. */
export function attributeMember(attribute) {
	if (attribute.type === 'JSXSpreadAttribute') return b.spread(attribute.argument);
	const { name: id, value } = attribute;
	const name = id.type === 'JSXNamespacedName' ? `${id.namespace.name}:${id.name.name}` : id.name;
	return b.prop(
		'init',
		/^(?!__proto__$)[A-Za-z_$][\w$]*$/.test(name) ? b.id(name) : b.literal(name),
		value == null
			? b.literal(true)
			: value.type === 'Literal'
				? b.literal(value.value)
				: (value.expression ?? value),
		// Uncomputed, this name would set the object's prototype.
		name === '__proto__',
	);
}

/**
 * The prop slots of each module binding. `propSlotsForImport` is the bundler's
 * proof for an imported component.
 *
 * @param {any} ast
 * @param {(request: string, imported: string) => ReadonlyMap<string, string> | undefined} [propSlotsForImport]
 */
export function collectPropSlots(ast, propSlotsForImport) {
	/** @type {Map<string, ReadonlyMap<string, string>>} */
	const components = new Map();
	for (const [name, component] of readPropSlots(ast, propSlotsForImport).components) {
		const slots = definedSlots(component.slots);
		if (slots !== undefined) components.set(name, slots);
	}
	return components;
}

/**
 * The prop slots of each component a module exports. `declared` has those of its
 * own components, by export name. `extended` has each export that is an imported
 * component, whose own slots only a bundler can read, with the members added.
 *
 * @param {any} ast
 */
export function findPropSlotExports(ast) {
	const { components, assigned } = readPropSlots(ast);
	/** @type {Map<string, ReadonlyMap<string, string>>} */
	const declared = new Map();
	const extended = [];
	const add = (exported, component) => {
		if (component === undefined) return;
		const { base, slots } = component;
		if (base === undefined) {
			const own = definedSlots(slots);
			if (own !== undefined) declared.set(exported, own);
		} else extended.push({ ...base, exported, propSlots: slots });
	};
	for (const { type, declaration, specifiers, source } of ast.body) {
		if (type === 'ExportDefaultDeclaration') {
			const value = unwrapTsExpr(declaration);
			add('default', assigned(value) ?? components.get(value.name ?? value.id?.name));
		} else if (type === 'ExportNamedDeclaration' && !source) {
			for (const { id } of declaration?.declarations ?? (declaration ? [declaration] : []))
				add(id?.name, components.get(id?.name));
			for (const { local, exported } of specifiers)
				add(exported.name ?? exported.value, components.get(local.name));
		}
	}
	return { declared, extended };
}

/**
 * The contract of a re-export (see findComponentContracts) from its target's,
 * which is null when the target has none or could not be read.
 *
 * @param {{ descriptorChildren: boolean, propSlots?: ReadonlyMap<string, string> } | null} target
 * @param {{ propSlots?: ReadonlyMap<string, string | null> }} reexport
 */
export function reexportedContract(target, { propSlots }) {
	if (propSlots === undefined) return target;
	const slots = definedSlots(new Map([...(target?.propSlots ?? []), ...propSlots]));
	const descriptorChildren = target?.descriptorChildren === true;
	return slots || descriptorChildren ? { descriptorChildren, propSlots: slots } : null;
}
