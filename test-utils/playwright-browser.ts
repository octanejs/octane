import { chromium, devices, firefox, webkit, type Browser, type LaunchOptions } from 'playwright';

export { devices };

const ENGINES = { chromium, firefox, webkit };
type BrowserName = keyof typeof ENGINES;

/**
 * The engine `launchBrowser` starts: the one `PLAYWRIGHT_BROWSER` names, or
 * Chromium. CI runs the suites whose Vitest project lists other engines in
 * `testExecution.browsers` once per engine with this set.
 */
export const browserName = selectBrowser(process.env.PLAYWRIGHT_BROWSER);

function selectBrowser(name = 'chromium'): BrowserName {
	if (Object.hasOwn(ENGINES, name)) return name as BrowserName;
	throw new Error(
		`PLAYWRIGHT_BROWSER must be chromium, firefox or webkit, not ${JSON.stringify(name)}.`,
	);
}

const CHROMIUM_WEBGL_ARGS = ['--enable-webgl', '--ignore-gpu-blocklist', '--use-angle=swiftshader'];

export function webglLaunchOptions(): LaunchOptions {
	return { headless: true, args: CHROMIUM_WEBGL_ARGS };
}

export async function launchBrowser(options?: LaunchOptions): Promise<Browser> {
	try {
		return await ENGINES[browserName].launch(options);
	} catch (cause) {
		const detail = cause instanceof Error ? cause.message : String(cause);
		if (
			!/executable (?:doesn't exist|does not exist)|browser.*(?:not found|download)/i.test(detail)
		) {
			throw cause;
		}
		throw new Error(
			`Playwright's ${browserName} could not be launched. Install it with \`pnpm exec playwright install ${browserName}\`.`,
			{ cause },
		);
	}
}
