// The content snapshot is the remote server's entire knowledge: these tests
// pin that the build-time imports actually captured the corpus (and stay in
// sync with the sources they mirror), because an empty snapshot would deploy
// and serve successfully — just uselessly.
import { describe, expect, it } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { DOCS, DOC_SLUGS, docBySlug } from '../src/content/docs.ts';
import { BINDING_CATEGORIES, BINDING_STATUSES, resolveBinding } from '../src/content/bindings.ts';
import { SKILLS, SKILL_NAMES } from '../src/content/skills.ts';
import { LLMS_TXT, LLMS_FULL_TXT } from '../src/content/llms.ts';
import { COMMUNITY_BINDING_GROUPS } from '../../website/src/content/community-bindings.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const communitySearchNames = new Set(
	COMMUNITY_BINDING_GROUPS.flatMap((group) => group.entries.flatMap((entry) => entry.searchNames)),
);

describe('docs snapshot', () => {
	it('carries every website doc plus the repo deep dives', async () => {
		const websiteDocs = (await readdir(join(repoRoot, 'website/src/content/docs'))).map((file) =>
			file.replace(/\.mdx?$/, ''),
		);
		const snapshotWebsiteSlugs = DOCS.filter((doc) => doc.source === 'website').map(
			(doc) => doc.slug,
		);
		expect(new Set(snapshotWebsiteSlugs)).toEqual(new Set(websiteDocs));
		expect(DOC_SLUGS).toContain('deferred-hydration-reference');
		expect(DOC_SLUGS).toContain('ssr');
		expect(DOC_SLUGS).toContain('differences-from-react-reference');
		expect(DOC_SLUGS).toContain('data');
		expect(DOC_SLUGS).toContain('data-reference');
		expect(DOC_SLUGS).toContain('signals-reference');
	});

	it('serves substantial markdown with frontmatter stripped', () => {
		for (const doc of DOCS) {
			expect(doc.markdown.length, doc.slug).toBeGreaterThan(500);
			expect(doc.markdown.startsWith('---'), doc.slug).toBe(false);
			expect(doc.url).toMatch(/^https:\/\//);
		}
	});

	it('sections the repo markdown docs by their ## headings', () => {
		const deferredHydration = docBySlug('deferred-hydration-reference')!;
		const ssr = docBySlug('ssr')!;
		const reference = docBySlug('differences-from-react-reference')!;
		expect(deferredHydration.sections.length).toBeGreaterThanOrEqual(3);
		expect(ssr.sections.length).toBeGreaterThanOrEqual(5);
		expect(reference.sections.length).toBeGreaterThanOrEqual(15);
		for (const section of [...deferredHydration.sections, ...ssr.sections, ...reference.sections]) {
			expect(section.id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
		}
	});
});

describe('bindings snapshot', () => {
	it('captures every public package status.json exactly once', async () => {
		const packages = await readdir(join(repoRoot, 'packages'), { withFileTypes: true });
		const withStatus = [];
		for (const entry of packages) {
			if (!entry.isDirectory()) continue;
			try {
				const packageRoot = join(repoRoot, 'packages', entry.name);
				await readFile(join(packageRoot, 'status.json'));
				const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
				if (manifest.private !== true) withStatus.push(entry.name);
			} catch {
				// no status.json — not a binding
			}
		}
		expect(new Set(BINDING_STATUSES.map((status) => status.dir))).toEqual(new Set(withStatus));
		expect(BINDING_STATUSES.length).toBeGreaterThan(20);
	});

	it('matches the curated catalog package-for-package', () => {
		const catalogued = BINDING_CATEGORIES.flatMap((category) => category.packages);
		expect(new Set(BINDING_STATUSES.map((status) => status.package))).toEqual(new Set(catalogued));
	});

	it('resolves npm name, directory name, and React upstream name', () => {
		expect(resolveBinding('@octanejs/zustand')?.package).toBe('@octanejs/zustand');
		expect(resolveBinding('zustand')?.package).toBe('@octanejs/zustand');
		expect(resolveBinding('@tanstack/react-query')?.package).toBe('@octanejs/tanstack-query');
		expect(resolveBinding('not-a-binding')).toBeUndefined();
	});

	it('keeps community projects outside the official binding snapshot', () => {
		const officialPackageNames = [
			...BINDING_CATEGORIES.flatMap((category) => category.packages),
			...BINDING_STATUSES.map((status) => status.package),
		];
		for (const packageName of officialPackageNames) {
			expect(packageName).toMatch(/^@octanejs\//);
			expect(communitySearchNames.has(packageName)).toBe(false);
		}
	});
});

describe('skills snapshot', () => {
	it('byte-matches the markdown shipped by @octanejs/mcp-server', async () => {
		const skillsDir = join(repoRoot, 'packages/octane-mcp-server/skills');
		const files = (await readdir(skillsDir)).filter((file) => file.endsWith('.md'));
		expect(new Set(SKILL_NAMES)).toEqual(new Set(files.map((file) => file.replace(/\.md$/, ''))));
		for (const file of files) {
			expect(SKILLS[file.replace(/\.md$/, '')]).toBe(await readFile(join(skillsDir, file), 'utf8'));
		}
	});
});

describe('llms text', () => {
	it('serves the website llms.txt verbatim', async () => {
		expect(LLMS_TXT).toBe(await readFile(join(repoRoot, 'website/public/llms.txt'), 'utf8'));
		for (const marker of [
			'## Deferred hydration',
			'<Hydrate when={visible',
			'split={false}',
			'prefetch={idle()}',
			'onHydrated',
		]) {
			expect(LLMS_TXT).toContain(marker);
		}
	});

	it('documents Strong-mode compiler checks in both agent summaries', () => {
		for (const text of [LLMS_TXT, LLMS_FULL_TXT]) {
			const strongGuide = text.split('## Strong mode\n')[1]?.split('\n## ')[0];
			expect(strongGuide).toBeDefined();
			for (const marker of [
				'"use strong"',
				'compiler: { strong: true }',
				'OCTANE_STRONG_RENDER_STATE_UPDATE',
				'OCTANE_STRONG_EFFECT_STATE_UPDATE',
				'OCTANE_STRONG_RENDER_REF_WRITE',
				'OCTANE_STRONG_RENDER_EFFECT_EVENT_CALL',
				'OCTANE_STRONG_EFFECT_EVENT_DEPENDENCY',
				'OCTANE_STRONG_RENDER_SNAPSHOT_MUTATION',
				'OCTANE_STRONG_RETAINED_ROW_MUTATION',
				'OCTANE_STRONG_RENDER_IMPURE_CALL',
				'author assertion',
				'unknown call',
				'`use*`',
				'useLinkedState',
				'useCallback',
				'useMemo',
				'useEffectEvent',
				'useLazyRef',
				'useLayoutSnapshot',
				'useTrackedLayoutSnapshot',
				'useInitialValue',
				'strongDependencies',
				'--strong-dependencies',
				'OCTANE_STRONG_RENDER_REF_READ',
				'OCTANE_STRONG_LOGICAL_JSX',
				'OCTANE_STRONG_DERIVED_WRITE',
				'OCTANE_STRONG_LOCAL_REASSIGNMENT',
				'OCTANE_STRONG_FOR_STATIC_ID',
				'OCTANE_STRONG_DEPENDENCY',
				'--strong-preview',
				'--fix',
				'/docs/strong-mode',
			]) {
				expect(strongGuide, marker).toContain(marker);
			}
		}

		// The guide those summaries point at is served whole, every code included.
		const strongMode = docBySlug('strong-mode')!;
		expect(strongMode).toMatchObject({
			source: 'website',
			url: 'https://octanejs.dev/docs/strong-mode',
		});
		expect(strongMode.sections).toContainEqual(
			expect.objectContaining({ id: 'strong-dependencies' }),
		);
		expect(strongMode.sections).toContainEqual(
			expect.objectContaining({ id: 'diagnostic-reference' }),
		);
		expect(strongMode.markdown).toContain('<h4 id="octane-strong-render-ref-read">');
		expect(LLMS_FULL_TXT).toContain(strongMode.markdown.trim());
	});

	it('documents module worker blocks in both agent summaries and Core APIs', () => {
		for (const text of [LLMS_TXT, LLMS_FULL_TXT]) {
			const workerGuide = text.split('## Worker modules\n')[1]?.split('\n## ')[0];
			expect(workerGuide).toBeDefined();
			for (const marker of [
				'module worker {',
				"from 'worker'",
				'?octane-worker',
				'octane/worker',
				'WorkerCallContext',
				'transfer(',
				'pooled(',
				'crossOriginIsolation',
				'/docs/core-apis#worker-modules',
			]) {
				expect(workerGuide, marker).toContain(marker);
			}
		}

		const coreApis = docBySlug('core-apis')!;
		expect(coreApis.sections).toContainEqual(expect.objectContaining({ id: 'worker-modules' }));
		expect(coreApis.markdown).toContain('module worker {');
		expect(LLMS_FULL_TXT).toContain(coreApis.markdown.trim());
	});

	it('publishes core browser requirements in both agent summaries', () => {
		const browserSupport = docBySlug('browser-support');
		expect(browserSupport).toMatchObject({
			title: 'Browser support',
			source: 'website',
			url: 'https://octanejs.dev/docs/browser-support',
		});
		expect(browserSupport!.sections).toContainEqual(
			expect.objectContaining({ id: 'required-apis' }),
		);
		expect(browserSupport!.markdown).toContain('replaceChildren');

		for (const text of [LLMS_TXT, LLMS_FULL_TXT]) {
			const browserGuide = text.split('## Browser support\n')[1]?.split('\n## ')[0];
			expect(browserGuide).toBeDefined();
			for (const marker of ['/docs/browser-support', 'replaceChildren']) {
				expect(browserGuide, marker).toContain(marker);
			}
		}
		expect(LLMS_FULL_TXT).toContain(browserSupport!.markdown.trim());
	});

	it('documents behavior-only ownership in the summary and full website corpus', () => {
		const ownershipGuide = LLMS_TXT.split(
			'## Behavior-only roots and external ownership\n',
		)[1]?.split('\n## ')[0];
		expect(ownershipGuide).toBeDefined();

		for (const marker of [
			'attachBehaviorRoot',
			'octane/behavior',
			'registerExternalRange',
			'registerBehavior',
			'preserveDOM',
			'/docs/core-apis#behavior-only-roots',
		]) {
			expect(ownershipGuide, marker).toContain(marker);
		}

		const coreApis = docBySlug('core-apis')!;
		expect(coreApis.sections).toContainEqual(
			expect.objectContaining({ id: 'behavior-only-roots' }),
		);
		expect(coreApis.markdown).toContain('attachBehaviorRoot');
		expect(LLMS_FULL_TXT).toContain(coreApis.markdown.trim());
	});

	it('lists the catalogued bindings package-for-package without duplicates', () => {
		const bindingsGuide = LLMS_TXT.split(
			'Bindings — reach for these when asked about the React equivalent:\n',
		)[1]?.split('\n## Source')[0];
		expect(bindingsGuide).toBeDefined();
		const mentioned = Array.from(
			bindingsGuide!.matchAll(/`(@octanejs\/[^`]+)`/g),
			(match) => match[1],
		);
		const catalogued = BINDING_CATEGORIES.flatMap((category) => category.packages);
		expect(new Set(mentioned)).toEqual(new Set(catalogued));
		expect(mentioned).toHaveLength(new Set(mentioned).size);
	});

	it('does not list community projects in the llms binding inventory', () => {
		const bindingsGuide = LLMS_TXT.split(
			'Bindings — reach for these when asked about the React equivalent:\n',
		)[1]?.split('\n## Source')[0];
		expect(bindingsGuide).toBeDefined();
		const mentioned = Array.from(
			bindingsGuide!.matchAll(/`((?:@[a-z0-9-]+\/)?[a-z0-9-]+(?:\/[a-z0-9-]+)?)`/g),
			(match) => match[1],
		);
		for (const packageName of mentioned) {
			expect(communitySearchNames.has(packageName), packageName).toBe(false);
		}
	});

	it('llms-full.txt extends llms.txt with the whole docs corpus', () => {
		expect(LLMS_FULL_TXT.startsWith(LLMS_TXT.trimEnd())).toBe(true);
		for (const doc of DOCS) {
			expect(LLMS_FULL_TXT).toContain(`# ${doc.title}`);
			expect(LLMS_FULL_TXT).toContain(doc.url);
		}
	});
});
