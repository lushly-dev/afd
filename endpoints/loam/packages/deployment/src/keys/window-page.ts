/** @fileoverview The key window's page (app keys amendment, 5.2): one form, on an origin where nothing of Loam's or an app's runs. */

import type { ModelService } from './services.js';

export const WINDOW_POLICY =
	"default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

/** Every value is this folder's own: a service's words, and a mark of letters and digits. */
export const windowPage = (service: ModelService, mark: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Add a ${service.title} key</title>
<link rel="stylesheet" href="/window.css">
<main data-service="${service.id}" data-mark="${mark}">
<h1>${service.title} key</h1>
<p>A key is like a password for your account with ${service.company}. What apps make with it is charged to that account.</p>
<form>
<label for="key">Key</label>
<input id="key" type="text" class="hidden-letters" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-describedby="said" autofocus>
<p id="said" role="status" tabindex="-1"></p>
<div class="actions">
<button type="submit" id="save">Save key</button>
<button type="button" id="unchecked" hidden>Save without checking</button>
<a class="get" href="${service.site}" target="_blank" rel="noopener noreferrer">Get a key from ${service.company}</a>
</div>
</form>
<p class="quiet">Loam keeps it encrypted on this computer and never shows it to an app.</p>
</main>
<script src="/window.js"></script>
</html>
`;

/** Loam's own colours and sizes (`loam-theme.css`), written out: this page loads nothing of the shell's. */
export const WINDOW_CSS = `:root{color-scheme:light dark;--text:#181b1a;--quiet:#48534b;--line:#869089;--ground:#f4f0ea;--field:#fff;--main:#181b1a;--on-main:#f4f0ea;--plain:rgba(24,27,26,.07);--ring:#28769e;--bad:#c42a1a}
@media (prefers-color-scheme:dark){:root{--text:#f4f0ea;--quiet:#ccc;--line:#767b78;--ground:#141515;--field:#0f1010;--main:#f4f0ea;--on-main:#141515;--plain:rgba(244,240,234,.09);--ring:#3d92bf;--bad:#ffab99}}
*{box-sizing:border-box}
body{margin:0;background:var(--ground);color:var(--text);font:14px/20px Inter,"Segoe UI",system-ui,sans-serif}
main{max-width:30rem;margin:0 auto;padding:1.5rem}
h1{margin:0 0 .75rem;font-size:1.125rem;line-height:1.5rem;font-weight:600}
p{margin:0 0 .75rem;overflow-wrap:anywhere}
label{display:block;margin:1rem 0 .25rem;font-weight:500}
input{width:100%;min-height:2rem;padding:.25rem .5rem;border:1px solid var(--line);border-radius:8px;background:var(--field);color:inherit;font:inherit}
.hidden-letters{-webkit-text-security:disc;text-security:disc}
#said{min-height:1.25rem;margin:.375rem 0 .75rem}
#said.bad{color:var(--bad)}
#said:focus{outline:none}
.actions{display:flex;flex-wrap:wrap;gap:.25rem}
button,.get{display:inline-flex;align-items:center;min-height:2rem;padding:0 .5rem;border:1px solid transparent;border-radius:8px;background:var(--plain);color:inherit;font:inherit;text-decoration:none;cursor:pointer}
#save{background:var(--main);color:var(--on-main)}
button:disabled{opacity:.55;cursor:default}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.quiet{margin-top:1.25rem;color:var(--quiet)}
[hidden]{display:none}
@media (forced-colors:active){button,.get{border-color:ButtonText}}
`;

/**
 * Before it sends a key, the page asks its address for the mark this page was made with. Loam may have stopped since, and
 * another program may answer there now.
 */
export const WINDOW_JS = `(() => {
	const main = document.querySelector('main');
	const { service, mark } = main.dataset;
	const field = document.getElementById('key');
	const said = document.getElementById('said');
	const save = document.getElementById('save');
	const unchecked = document.getElementById('unchecked');
	const say = (text, bad) => {
		said.textContent = text;
		said.className = bad ? 'bad' : '';
	};
	const STOPPED = 'Loam has stopped or started again. Close this window and open it from Settings.';
	async function ours() {
		try {
			const answer = await fetch('/mark', { cache: 'no-store', redirect: 'error' });
			return answer.ok && (await answer.text()) === mark;
		} catch {
			return false;
		}
	}
	async function send(check) {
		const key = field.value.trim();
		if (!key) return say('Paste the key first.', true);
		save.disabled = unchecked.disabled = true;
		unchecked.hidden = true;
		say(check ? 'Checking the key\\u2026' : 'Saving\\u2026');
		try {
			if (!(await ours())) return say(STOPPED, true);
			const answer = await fetch('/key/' + service + (check ? '' : '?unchecked=1'), {
				method: 'PUT',
				headers: { 'content-type': 'text/plain' },
				body: key,
				redirect: 'error',
			});
			const { saved, error } = await answer.json();
			if (saved) {
				field.value = '';
				// The place that has said how it went all along, so that a screen reader says this as well.
				for (const part of said.parentElement.children) part.hidden = part !== said;
				say('Saved. You can close this window.');
				said.focus();
				// Where the browser lets a page close itself, the person is back in Loam by themselves.
				setTimeout(() => close(), 1200);
				return;
			}
			say(error.message + ' ' + error.suggestion, true);
			unchecked.hidden = error.code !== 'KEY_NOT_CHECKED';
			// A button that is off for a while loses the focus.
			(unchecked.hidden ? field : unchecked).disabled = false;
			(unchecked.hidden ? field : unchecked).focus();
		} catch {
			say(STOPPED, true);
		} finally {
			save.disabled = unchecked.disabled = false;
		}
	}
	document.querySelector('form').addEventListener('submit', (event) => {
		event.preventDefault();
		void send(true);
	});
	unchecked.addEventListener('click', () => void send(false));
	field.addEventListener('input', () => {
		unchecked.hidden = true;
		say('');
	});
})();
`;
