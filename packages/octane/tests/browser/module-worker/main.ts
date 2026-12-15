import { createRoot } from 'octane';
import { Stats } from './stats.tsrx';
import { Remote } from './remote.tsrx';
import { Tally } from './tally.tsrx';

for (const component of [Stats, Remote, Tally]) {
	createRoot(document.body.appendChild(document.createElement('div'))).render(component);
}
