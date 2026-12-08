/** The separate-build worker host: a registry the build would generate. */
import { serve } from './serve.ts';

const registry = { block: () => import('./block.ts') };
serve((key) => registry[key as keyof typeof registry]());
