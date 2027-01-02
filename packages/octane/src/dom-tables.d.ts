// Hand-written declarations for dom-tables.js (a plain-JS module so the
// verbatim-shipped compiler can import it — see the module header). Keep in
// step with the runtime exports; `constants.ts` re-exports the public tables
// with these same types.
export const VOID_ELEMENTS: Set<string>;
export const RAW_TEXT_CONTENT: Set<string>;
export const READ_ONLY_VALUE_INPUT_TYPES: Set<string>;
export function inputValueConstraintType(name: string): 'range' | 'email' | 'color' | null;
export const BOOLEAN_ATTR_PROPS: Set<string>;
export const MUST_USE_PROPERTY_PROPS: Set<string>;
export const POSITIVE_NUMERIC_ATTR_PROPS: Set<string>;
export const SVG_ONLY_TAGS: Set<string>;
export const HTML_ONLY_TAGS: Set<string>;
export const SVG_BREAKOUT_TAGS: Set<string>;
export const MATHML_ONLY_TAGS: Set<string>;
export const ATTRIBUTE_ALIASES: Map<string, string>;
export function isEnumeratedBooleanAttr(name: string): boolean;
export function isSvgBooleanAttr(name: string): boolean;
export { isUnitlessStyleProp, cssStyleValue, hyphenateStyleName } from './style-values.js';
