import { createRoot } from 'octane';
import { Stats } from './stats.tsrx';
import { Remote } from './remote.tsrx';
import './tally.tsrx';

for (const component of [Stats, Remote]) {
	createRoot(document.body.appendChild(document.createElement('div'))).render(component);
}
