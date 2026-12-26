import type { JSX, OpaqueRef, Octane } from 'octane/jsx-runtime';
import type { JSX as StrongJSX } from 'octane/strong/jsx-runtime';

declare const token: OpaqueRef;
const div: JSX.IntrinsicElements['div']['ref'] = token;
const svg: StrongJSX.IntrinsicElements['svg']['ref'] = [{ current: null }, [token]] as const;
// @ts-expect-error No public constructor or structural brand.
const fake: OpaqueRef = {};
// @ts-expect-error Spreading cannot copy token identity.
const copy: OpaqueRef = { ...token };
// @ts-expect-error Tokens do not expose an element.
token.current;
// @ts-expect-error Tokens are not callbacks.
token(document.body);
// @ts-expect-error Non-element targets cannot use a DOM token.
const handle: Octane.Ref<{ focus(): void }> = token;
// @ts-expect-error The compiler ABI cannot mint opaque refs.
import { createOpaqueRef } from 'octane/internal/client';
