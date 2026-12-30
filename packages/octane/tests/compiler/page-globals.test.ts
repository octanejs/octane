// @vitest-environment node

import { expect, it } from 'vitest';
import { PAGE_ONLY_GLOBALS } from '../../src/compiler/page-globals.js';
import { pageOnlyGlobals } from '../../scripts/generate-page-globals.mjs';

it("lists the DOM lib's globals that this TypeScript's webworker lib lacks", () => {
	// After a TypeScript upgrade: node packages/octane/scripts/generate-page-globals.mjs
	expect([...PAGE_ONLY_GLOBALS]).toEqual(pageOnlyGlobals());
});
