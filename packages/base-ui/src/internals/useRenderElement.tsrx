import * as React from 'octane';
import * as ReactInternal from 'octane/internal/client';
import { useMergedRefs, useMergedRefsN } from '@octanejs/base-ui-utils/useMergedRefs';
import { mergeObjects } from '@octanejs/base-ui-utils/mergeObjects';
import { warn } from '@octanejs/base-ui-utils/warn';
import { EMPTY_OBJECT } from '@octanejs/base-ui-utils/empty';
import type { BaseUIComponentProps, ComponentRenderFn, HTMLProps, WithBaseUIEvent } from './types';
import { getStateAttributesProps, type StateAttributesMapping } from './getStateAttributesProps';
import { resolveClassName } from '../utils/resolveClassName';
import { resolveStyle } from '../utils/resolveStyle';
import { mergeStyles } from '../utils/mergeStyles';
import { mergeProps, mergePropsN, mergeClassNames } from '../merge-props';

export type DefaultTagName = keyof typeof defaultHosts;

/**
 * Renders a Base UI element.
 *
 * @param element The default HTML element to render. Can be overridden by the `render` prop.
 * @param componentProps An object containing the `render` and `className` props to be used for element customization. Other props are ignored.
 * @param params Additional parameters for rendering the element.
 */
export function useRenderElement<
	State extends Record<string, any>,
	RenderedElementType extends Element,
	TagName extends DefaultTagName | undefined,
	Enabled extends boolean | undefined = undefined,
>(
	element: TagName,
	componentProps: UseRenderElementComponentProps<State>,
	params: UseRenderElementParameters<State, RenderedElementType, TagName, Enabled> = {},
): Enabled extends false ? null : React.ReactElement {
	const renderProp = componentProps.render;

	const outProps = useRenderElementProps(componentProps, params);

	if (params.enabled === false) {
		return null as Enabled extends false ? null : React.ReactElement;
	}

	const state = params.state ?? (EMPTY_OBJECT as State);
	return evaluateRenderProp(element, renderProp, outProps, state) as Enabled extends false
		? null
		: React.ReactElement;
}

/**
 * Computes render element final props.
 */
function useRenderElementProps<
	State extends Record<string, any>,
	RenderedElementType extends Element,
	TagName extends DefaultTagName | undefined,
	Enabled extends boolean | undefined,
>(
	componentProps: UseRenderElementComponentProps<State>,
	params: UseRenderElementParameters<State, RenderedElementType, TagName, Enabled>,
): HTMLProps {
	// OCTANE DIVERGENCE[ref-as-prop-class-composition][differential:base-ui-render-element]: compose native element props and refs.
	const { className: classNameProp, style: styleProp } = componentProps;

	const {
		state = EMPTY_OBJECT as State,
		ref,
		props,
		stateAttributesMapping,
		enabled = true,
	} = params;

	const className = enabled ? resolveClassName(classNameProp, state) : undefined;
	const style = enabled ? resolveStyle(styleProp, state) : undefined;

	const stateProps = enabled
		? getStateAttributesProps(state, stateAttributesMapping)
		: EMPTY_OBJECT;

	const resolvedProps = enabled && props ? resolveRenderFunctionProps<TagName>(props) : undefined;

	// Ensure outProps is always a new mutable object when enabled, never EMPTY_OBJECT.
	// This prevents potential TypeError when setting ref, className, or style properties,
	// since EMPTY_OBJECT is frozen and mutations would fail in strict mode.
	const outProps: HTMLProps = enabled
		? (mergeObjects(stateProps, resolvedProps) ?? {})
		: EMPTY_OBJECT;

	// OCTANE DIVERGENCE[render-function-only][ordinary:base-ui-render-function-only]: `render` is
	// always a function, so there is no element ref to merge, and the merged-ref hook runs on the
	// server too instead of behind a `typeof document` check. Hooks are keyed by call site, so each
	// branch keeps its own merged ref.
	if (enabled) {
		outProps.ref = Array.isArray(ref)
			? useMergedRefsN([outProps.ref, ...ref])
			: useMergedRefs(outProps.ref, ref);
	}

	if (!enabled) {
		return EMPTY_OBJECT;
	}

	if (className !== undefined) {
		outProps.className = mergeClassNames(
			ReactInternal.normalizeClass(outProps.className),
			className,
		);
	}

	if (style !== undefined) {
		outProps.style = mergeStyles(outProps.style, style);
	}

	return outProps;
}

function resolveRenderFunctionProps<TagName extends DefaultTagName | undefined>(
	props: NonNullable<UseRenderElementParameters<any, any, TagName, any>['props']>,
): RenderFunctionProps<TagName> {
	if (Array.isArray(props)) {
		return mergePropsN(props) as RenderFunctionProps<TagName>;
	}

	return mergeProps(undefined, props) as RenderFunctionProps<TagName>;
}

const COMPONENT_IDENTIFIER_PATTERN = /^[A-Z][A-Za-z0-9$]*$/;
const LOWERCASE_CHARACTER_PATTERN = /[a-z]/;

function evaluateRenderProp<T extends React.ElementType, S>(
	element: DefaultTagName | undefined,
	render: BaseUIComponentProps<T, S>['render'],
	props: HTMLProps,
	state: S,
): React.ReactElement {
	if (render) {
		// OCTANE DIVERGENCE[render-function-only][ordinary:base-ui-render-function-only]: `render`
		// takes only a function. An element would need `isValidElement` and `cloneElement`, which
		// Strong mode rejects, so it throws in every build and names the function form.
		if (typeof render !== 'function') {
			throw new Error(
				[
					'Base UI: The `render` prop takes a function. Pass `render={(props) => <a {...props} />}` instead of `render={<a />}`.',
					'Merge props the element sets with `mergeProps(props, { ... })` from `@octanejs/base-ui/merge-props`.',
				].join('\n'),
			);
		}
		if (process.env.NODE_ENV !== 'production') {
			warnIfRenderPropLooksLikeComponent(render);
		}
		return render(props, state);
	}
	if (typeof element === 'string') return renderTag(element, props);
	// Unreachable, but the typings on `useRenderElement` need to be reworked
	// to annotate it correctly.
	throw new Error('Base UI: Render element or function are not defined.');
}

function warnIfRenderPropLooksLikeComponent(renderFn: { name: string }) {
	const functionName = renderFn.name;
	if (functionName.length === 0) {
		return;
	}

	if (!COMPONENT_IDENTIFIER_PATTERN.test(functionName)) {
		return;
	}

	if (!LOWERCASE_CHARACTER_PATTERN.test(functionName)) {
		return;
	}

	warn(
		`The \`render\` prop received a function named \`${functionName}\` that starts with an uppercase letter.`,
		'This usually means a React component was passed directly as `render={Component}`.',
		'Base UI calls `render` as a plain function, which can break the Rules of Hooks during reconciliation.',
		'If this is an intentional render callback, rename it to start with a lowercase letter.',
		'Use `render={(props) => <Component {...props} />}` instead.',
		'https://base-ui.com/r/invalid-render-prop',
	);
}

// OCTANE DIVERGENCE[render-function-only][ordinary:base-ui-render-function-only]:
// Strong hosts must be literal. Call these renderers directly to return a host
// descriptor with the caller's key and ref, without another component boundary.
const defaultHosts = {
	a: React.tag`a`,
	button: (props: Record<string, any>) => <button type="button" {...props} key={props.key} />,
	div: React.tag`div`,
	fieldset: React.tag`fieldset`,
	form: React.tag`form`,
	h2: React.tag`h2`,
	h3: React.tag`h3`,
	img: (props: Record<string, any>) => <img alt="" {...props} key={props.key} />,
	input: React.tag`input`,
	label: React.tag`label`,
	li: React.tag`li`,
	nav: React.tag`nav`,
	output: React.tag`output`,
	p: React.tag`p`,
	span: React.tag`span`,
	ul: React.tag`ul`,
};

function renderTag(name: DefaultTagName, props: Record<string, any>) {
	if (!Object.hasOwn(defaultHosts, name)) {
		throw new TypeError(
			'Base UI: Unsupported defaultTagName. Use a render function to choose another host.',
		);
	}
	return defaultHosts[name](props);
}

type RenderFunctionProps<TagName> = TagName extends keyof React.JSX.IntrinsicElements
	? Omit<React.JSX.IntrinsicElements[TagName], 'ref' | 'style'> & {
			ref?: React.Ref<Element>;
			style?: React.CSSProperties | undefined;
		}
	: HTMLProps;

export type UseRenderElementParameters<
	State,
	RenderedElementType extends Element,
	TagName,
	Enabled extends boolean | undefined,
> = {
	/**
	 * If `false`, the hook will skip most of its internal logic and return `null`.
	 * This is useful for rendering a component conditionally.
	 * @default true
	 */
	enabled?: Enabled | undefined;
	/**
	 * @deprecated
	 */
	propGetter?: ((externalProps: HTMLProps) => HTMLProps) | undefined;
	/**
	 * The ref to apply to the rendered element.
	 */
	ref?: React.Ref<RenderedElementType> | (React.Ref<RenderedElementType> | undefined)[] | undefined;
	/**
	 * The state of the component.
	 */
	state?: State | undefined;
	/**
	 * Intrinsic props to be spread on the rendered element.
	 */
	props?:
		| WithBaseUIEvent<RenderFunctionProps<TagName>>
		| Array<
				| WithBaseUIEvent<RenderFunctionProps<TagName>>
				| undefined
				| ((props: RenderFunctionProps<TagName>) => RenderFunctionProps<TagName>)
		  >
		| undefined;
	/**
	 * A mapping of state to `data-*` attributes.
	 */
	stateAttributesMapping?: StateAttributesMapping<State> | undefined;
};

export interface UseRenderElementComponentProps<State> {
	/**
	 * The class name to apply to the rendered element.
	 * Can be a string or a function that accepts the state and returns a string.
	 */
	className?: string | ((state: State) => string | undefined) | undefined;
	/**
	 * The render function that replaces the default element.
	 */
	render?: undefined | ComponentRenderFn<Omit<HTMLProps, 'ref'>, State>;
	/**
	 * The style to apply to the rendered element.
	 * Can be a style object or a function that accepts the state and returns a style object.
	 */
	style?: React.CSSProperties | ((state: State) => React.CSSProperties | undefined) | undefined;
}

export interface UseRenderElementState {}

// Bundlers replace this expression; keep the build constant local to this module.
declare const process: { env: { NODE_ENV?: string } };
