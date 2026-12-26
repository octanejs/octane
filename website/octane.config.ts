import { defineConfig } from '@octanejs/app-core/config';
import { threeRenderers } from '@octanejs/three/config';

export default defineConfig({
	compiler: {
		strong: true,
		// Every Octane package the site renders must compile under Strong mode.
		strongDependencies: { require: true, allow: [] },
		// Imported helpers may not read a clock, randomness, or a browser global in render.
		strongImports: true,
		renderers: threeRenderers,
	},
});
