import { createRoot } from 'octane';
import { App } from './App.tsrx';
import { channelURL } from './router';
import './styles.css';

if (!window.location.pathname.startsWith('/channels/')) {
	history.replaceState(null, '', channelURL('general'));
}

const target = document.getElementById('root');
if (target === null) throw new Error('Relay requires a #root element');

createRoot(target).render(App);
