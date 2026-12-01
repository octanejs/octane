import '../../shared/api.js';
import '../../shared/probe.js';
import { createRoot } from 'octane';
import { RouterProvider } from 'octane/router';
import { router } from './router.ts';

createRoot(document.getElementById('main')).render(RouterProvider, { router });
