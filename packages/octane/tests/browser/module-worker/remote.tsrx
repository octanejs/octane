import { fill, lazy, total, version } from './stats.tsrx?octane-worker';
import { api } from './api.ts';

Object.assign(api, { fill, lazy, total, version });

export function Remote() @{
	<p>remote</p>
}
