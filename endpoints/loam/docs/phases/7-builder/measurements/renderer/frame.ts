import './kit';
import { startRenderer } from './renderer';

// Bootstrap: the parent hands a port; the author's code arrives as text and runs as a blob worker.
addEventListener('message', (event) => {
	if (event.source !== parent || typeof event.data?.code !== 'string' || event.ports.length !== 1)
		return;
	const channel = new MessageChannel();
	startRenderer(channel.port1, document.body.appendChild(document.createElement('main')));
	const url = URL.createObjectURL(new Blob([event.data.code], { type: 'text/javascript' }));
	const w = new Worker(url);
	w.onmessage = (e) => {
		(window as unknown as { result: unknown }).result = e.data;
	};
	w.postMessage(null, [channel.port2]);
});
