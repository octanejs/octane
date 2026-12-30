import type { Octane } from './jsx-runtime.js';

/**
 * Type surface for components the shared TSRX transform's type-only output
 * imports from this subpath: the boundaries it renders for `@try` and the
 * `Dynamic` component it uses to type-check dynamic tags. Runtime compilation
 * lowers these constructs directly and never imports this module, so nothing
 * calls these values.
 *
 * One virtual TSX lowering serves every renderer, so neither boundary can take
 * the DOM runtime's component types: a universal renderer's JSX (ink, Lynx,
 * OpenTUI) types `JSX.Element` as the closed `UniversalRenderable` and declares
 * no `JSX.ElementType`, so it rejects a component returning `void` or
 * `unknown`. Both return `never`, which every renderer's JSX accepts.
 *
 * `content` is the transform's expression-position prop form of children. The
 * `@catch` clause becomes a function-typed `fallback`, which gives authored
 * `@catch (error, reset)` bindings contextual parameter types under
 * `noImplicitAny`.
 */

interface BoundaryContentProps {
	content?: unknown;
	children?: unknown;
}

function typeOnlyBoundary(): void {}

export const Suspense = typeOnlyBoundary as unknown as (
	props: BoundaryContentProps & { fallback?: unknown },
) => never;

export const TsrxErrorBoundary = typeOnlyBoundary as unknown as (
	props: BoundaryContentProps & {
		fallback?: (error: unknown, reset: () => void) => unknown;
	},
) => never;

/**
 * A DOM component's template children: the render function they compile to
 * (see `isChildrenBlock`), not the children as written. The type-only output
 * passes them through `childrenBlock` so the `children` prop is checked
 * against a function. A call, unlike a closure, keeps the template's narrowing.
 */
export type ChildrenBlock = () => never;

/**
 * The type `descriptorChildren` adds to a component. The bundler proves a
 * marked import through the module graph, which one file's type-only output
 * cannot see, so that output passes an imported tag to `childrenBlock` and the
 * tag's type decides. The marker follows re-exports, and a consumer is
 * rechecked when its exporter gains or loses it.
 */
export interface DescriptorChildrenMarker {
	readonly '~octane.descriptorChildren'?: true;
}

/**
 * A marked component's children are descriptors, whose shape this call cannot
 * see, so they type as `never` and its `children` prop accepts them.
 */
export const childrenBlock = typeOnlyBoundary as unknown as <C = unknown>(
	children: unknown,
	component?: C,
) => C extends DescriptorChildrenMarker ? never : ChildrenBlock;

/**
 * The attributes of a prop slot (see `propSlot`): the fields of its parent's
 * `K` prop. A slot's own type cannot name its parent's type arguments, so the
 * type-only output passes the parent's attributes as `octane-slot-of`, which
 * infers them; `NoInfer` keeps the slot's attributes checked against that
 * inference. The index signature accepts any copy, because the parent itself
 * reports its mistakes; a union of props omits it, since the copy selects the
 * member. TypeScript ignores an unknown hyphenated attribute, so
 * the output adds one to every member child and an ordinary component is
 * unaffected. A slot outside its parent gets none, and fails to check.
 *
 * `K` is unconstrained because a constraint on `P` stops TypeScript from
 * keeping the component's type parameters.
 */
export type PropSlotProps<P, K, Union = P> = P extends unknown
	? NoInfer<K extends keyof P ? P[K] : never> & {
			'octane-slot-of': (Partial<P> | ([Union] extends [P] ? Record<string, unknown> : never)) & {
				'~octane.slot'?: K;
			};
		}
	: never;

type SlotProp<T> = T extends (props: infer P) => unknown
	? P extends { 'octane-slot-of': { '~octane.slot'?: infer K } }
		? Extract<K, string>
		: never
	: never;

/**
 * The props that the prop slots among `tags` supply. The type-only output
 * spreads it last on their parent, which then neither misses those props nor
 * accepts them twice. Other tags supply nothing.
 */
export const propSlotProps = typeOnlyBoundary as unknown as <T extends unknown[]>(
	...tags: T
) => { [K in SlotProp<T[number]>]: never };

type DynamicTag = string | ((props: any) => unknown);

type DynamicTagProps<
	T extends DynamicTag,
	IntrinsicElements extends object,
> = T extends keyof IntrinsicElements
	? IntrinsicElements[T]
	: T extends string
		? IntrinsicElements[keyof IntrinsicElements]
		: T extends (props: infer Props) => unknown
			? Props
			: never;

/** Preserve the selected host element's or component's props in Volar's TSX view. */
export type DynamicFor<IntrinsicElements extends object> = <T extends DynamicTag>(
	props: { is: T } & DynamicTagProps<T, IntrinsicElements>,
) => never;

export const Dynamic = typeOnlyBoundary as unknown as DynamicFor<Octane.JSX.IntrinsicElements>;
