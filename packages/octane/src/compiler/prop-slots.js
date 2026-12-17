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
 * Reads a module's prop slots. `components` maps a module binding to its slots,
 * and `assigned` reads those of an `Object.assign(Root, { … })` expression.
 * Slots are a Map from member name to the prop it supplies.
 */
function readPropSlots(ast, propSlotsForImport) {
	/** @type {Map<string, ReadonlyMap<string, string>>} */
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
			const slots = propSlotsForImport?.(request, name);
			if (slots !== undefined) components.set(local.name, slots);
		}
	}

	// The prop of each `const Input = propSlot(Root, 'input')`.
	const members = new Map();
	const propOf = (expression) => {
		const value = unwrapTsExpr(expression);
		if (value?.type === 'Identifier') return members.get(value.name);
		if (value?.type !== 'CallExpression' || !markers.has(value.callee.name)) return undefined;
		const prop = unwrapTsExpr(value.arguments[1])?.value;
		return typeof prop === 'string' ? prop : undefined;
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
		const slots = new Map(components.get(target?.name));
		for (const { key, value, computed } of sources.flatMap((source) => source.properties ?? [])) {
			if (key === undefined || computed) continue;
			const member = key.name ?? key.value;
			const prop = propOf(value);
			if (prop === undefined) slots.delete(member);
			else slots.set(member, prop);
		}
		return slots.size === 0 ? undefined : slots;
	};

	if (markers.size > 0) {
		for (const statement of ast.body) {
			const declaration =
				statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
				for (const { id, init } of declaration.declarations) {
					const prop = propOf(init);
					if (prop !== undefined) members.set(id.name, prop);
					const slots = assigned(init);
					if (slots !== undefined) components.set(id.name, slots);
				}
			} else if (statement.expression?.type === 'AssignmentExpression') {
				// `ActionItem.Input = propSlot(ActionItem, 'input')`
				const { left, right } = statement.expression;
				const prop =
					left.object?.type === 'Identifier' && !left.computed ? propOf(right) : undefined;
				if (prop !== undefined) {
					const { name } = left.object;
					components.set(name, new Map(components.get(name)).set(left.property.name, prop));
				}
			}
		}
	}
	return { components, assigned };
}

/** The object-literal member a JSX attribute supplies; the caller gives it an origin. */
export function attributeMember(attribute) {
	if (attribute.type === 'JSXSpreadAttribute') return b.spread(attribute.argument);
	const { name: id, value } = attribute;
	const name = id.type === 'JSXNamespacedName' ? `${id.namespace.name}:${id.name.name}` : id.name;
	return b.prop(
		'init',
		/^[A-Za-z_$][\w$]*$/.test(name) ? b.id(name) : b.literal(name),
		value == null
			? b.literal(true)
			: value.type === 'Literal'
				? b.literal(value.value)
				: (value.expression ?? value),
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
	return readPropSlots(ast, propSlotsForImport).components;
}

/**
 * The prop slots of each component a module declares and exports, by export
 * name. Re-exports are the bundler's to follow.
 *
 * @param {any} ast
 */
export function findPropSlotExports(ast) {
	const { components, assigned } = readPropSlots(ast);
	/** @type {Map<string, ReadonlyMap<string, string>>} */
	const exports = new Map();
	const add = (exported, slots) => {
		if (slots !== undefined) exports.set(exported, slots);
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
	return exports;
}
