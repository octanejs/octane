// The docs registry: slug → compiled MDX document (+ sidebar metadata).
// Static imports keep every document in both module graphs (server-compiled
// for SSR, client-compiled for hydration/navigation) — fine at this scale.
// The component-free metadata lives in docs-meta.ts (shared with the remote
// MCP server); this module zips it with the compiled components.
import QuickStart from './docs/quick-start.mdx';
import BuildTools from './docs/build-tools.mdx';
import FrameworkIntegrations from './docs/framework-integrations.mdx';
import Cli from './docs/cli.mdx';
import CoreApis from './docs/core-apis.mdx';
import Signals from './docs/signals.mdx';
import Data from './docs/data.mdx';
import Styling from './docs/styling.mdx';
import TsrxVsTsx from './docs/tsrx-vs-tsx.mdx';
import StrongMode from './docs/strong-mode.mdx';
import CompilerDiagnostics from './docs/compiler-diagnostics.mdx';
import DifferencesFromReact from './docs/differences-from-react.mdx';
import Lynx from './docs/lynx.mdx';
import ReactCompat from './docs/react-compat.mdx';
import Storybook from './docs/storybook.mdx';
import PublishingLibraries from './docs/publishing-libraries.mdx';
import BrowserSupport from './docs/browser-support.mdx';
import Bindings from './docs/bindings.mdx';
import Profiling from './docs/profiling.mdx';
import BestPractices from './docs/best-practices.md';
import { docsMeta, type DocMeta, type DocSection } from './docs-meta.ts';

export type { DocSection };

export interface DocEntry extends DocMeta {
	component: (props?: Record<string, unknown>) => unknown;
	image: string;
}

const previews = import.meta.glob<string>('../../.doc-previews/*.png', {
	eager: true,
	import: 'default',
	query: '?no-inline',
});

const components: Record<string, DocEntry['component']> = {
	'quick-start': QuickStart,
	'build-tools': BuildTools,
	'framework-integrations': FrameworkIntegrations,
	cli: Cli,
	'core-apis': CoreApis,
	signals: Signals,
	data: Data,
	styling: Styling,
	'tsrx-vs-tsx': TsrxVsTsx,
	'strong-mode': StrongMode,
	'compiler-diagnostics': CompilerDiagnostics,
	'best-practices': BestPractices,
	'differences-from-react': DifferencesFromReact,
	lynx: Lynx,
	'react-compat': ReactCompat,
	storybook: Storybook,
	profiling: Profiling,
	'publishing-libraries': PublishingLibraries,
	'browser-support': BrowserSupport,
	bindings: Bindings,
};

export const docs: DocEntry[] = docsMeta.map((meta) => {
	const component = components[meta.slug];
	if (!component)
		throw new Error(`docs-meta.ts entry '${meta.slug}' has no document import in docs.ts`);
	return { ...meta, component, image: previews[`../../.doc-previews/${meta.slug}.png`] };
});

export const docGroups = ['Start here', 'Learn Octane', 'Explore'].map((title) => ({
	title,
	docs: docs.filter((doc) => doc.group === title),
}));

export const defaultDoc = docs[0];

export function findDoc(slug: string | undefined): DocEntry | undefined {
	if (!slug) return defaultDoc;
	return docs.find((d) => d.slug === slug);
}
