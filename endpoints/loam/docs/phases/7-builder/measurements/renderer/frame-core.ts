import { startRenderer } from './renderer';

addEventListener('message', (event) => {
	if (event.source !== parent || typeof event.data?.code !== 'string') return;
	const channel = new MessageChannel();
	startRenderer(channel.port1, document.body.appendChild(document.createElement('main')));
	const url = URL.createObjectURL(new Blob([event.data.code], { type: 'text/javascript' }));
	new Worker(url).postMessage(null, [channel.port2]);
});
