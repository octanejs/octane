/// <reference types="node" />
import { resolve } from 'node:path';
import { createOctaneCompiler } from 'octane/compiler/bundler';
import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');

it.each([
	['useScreenSize', "import useScreenSize from './responsive/hooks/useScreenSize.tsrx';"],
	['useTransition', "import { useTransition } from './internal/spring.tsrx';"],
])('compiles a Strong component that calls %s with strongImports', (hook, statement) => {
	const compiler = createOctaneCompiler({ root, strongImports: true });
	const source = `'use strong';
${statement}
export function App() @{
	const value = ${hook}([], {});
	<p>{String(value) as string}</p>
}
`;
	expect(() =>
		compiler.transform(source, resolve(root, 'src/App.tsrx'), { environment: 'client' }),
	).not.toThrow();
});
