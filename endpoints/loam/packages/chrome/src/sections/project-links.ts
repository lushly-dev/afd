/**
 * @fileoverview The workspace sidebar offers projects the current person can enter. Boot and
 * the identity gate run first. Inside a project the document tree takes the same place.
 */
import { attr, css, FASTElement, html } from '@lushly-dev/fast-element';
import { focusMainHeading } from '../apps/focus-fallback.js';
import type { LoamShell } from '../elements/shell.js';
import { quietButton } from '../elements/styles.js';
import { resetsProjectAccess } from './dom.js';

interface ProjectLink {
	id: string;
	name: string;
}

const template = html<LoamProjectLinks>`
	<nav aria-label="Projects">
		<div class="projects"></div>
		<button class="quiet" type="button" @click="${(x) => x.open()}">
			<violet-icon icon="system/grid" decorative></violet-icon>All projects
		</button>
	</nav>
	<p role="alert"></p>
`;

const styles = css`
	:host([hidden]), p:empty { display: none; }
	:host { display:block; }
	.projects:not(:empty) {
		padding-block-end:var(--violet-space-stack-group);
		margin-block-end:var(--violet-space-stack-group);
		border-block-end:1px solid var(--violet-color-border-subtle);
	}
	.quiet {
		inline-size:100%;
		justify-content:start;
		gap:var(--violet-space-inline-group);
		text-align:start;
	}
	.quiet violet-icon {
		flex:none;
		--violet-icon-size:var(--violet-type-body-line);
	}
	span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
	p { font-size:var(--violet-type-label-size); color:var(--violet-color-text-secondary); }
`;

class LoamProjectLinks extends FASTElement {
	// Assigned on the unupgraded element in the first frame.
	declare shell: LoamShell;
	#off?: () => void;
	#revision = 0;

	override connectedCallback(): void {
		super.connectedCallback();
		this.#off = this.shell.kernel?.subscribe((event) => {
			if (resetsProjectAccess(event)) {
				this.shadowRoot?.querySelector('.projects')?.replaceChildren();
				this.shadowRoot?.querySelector('p')?.replaceChildren();
				void this.read();
			} else if (event.success && event.mutation && event.command.startsWith('project-'))
				void this.read();
		});
		void this.read();
	}

	override disconnectedCallback(): void {
		this.#revision++;
		this.#off?.();
		super.disconnectedCallback();
	}

	hiddenChanged(): void {
		if (this.isConnected && this.shell) void this.read();
	}

	async read(): Promise<void> {
		const revision = ++this.#revision;
		const list = this.shadowRoot?.querySelector('.projects');
		if (!list) return;
		if (this.hidden || this.shell.gate) {
			list.replaceChildren();
			return;
		}
		const result = await this.shell.kernel?.call<{ projects: ProjectLink[] }>('project-list', {
			limit: 12,
		});
		if (revision !== this.#revision) return;
		const focused = (this.shadowRoot?.activeElement as HTMLElement | null)?.dataset.project;
		list.replaceChildren();
		if (!result?.success) return;
		for (const project of result.data?.projects ?? []) {
			const button = this.ownerDocument.createElement('button');
			button.type = 'button';
			button.dataset.project = project.id;
			button.className = 'quiet';
			const icon = this.ownerDocument.createElement('violet-icon');
			icon.setAttribute('icon', 'system/folder');
			icon.setAttribute('decorative', '');
			const name = this.ownerDocument.createElement('span');
			name.dir = 'auto';
			name.textContent = project.name;
			button.append(icon, name);
			button.addEventListener('click', () => void this.open(project.id));
			list.append(button);
			if (focused === project.id) button.focus();
		}
	}

	async open(project?: string): Promise<void> {
		const { shell } = this;
		const kernel = shell.kernel;
		if (!kernel) return;
		const revision = this.#revision;
		if (shell.presentation.sidebar === 'drawer') await shell.toggle('sidebar');
		if (revision !== this.#revision) return;
		const result = project
			? await kernel.call('scope-set', { project, app: null })
			: await kernel.call('section-open', { section: 'projects' });
		if (result.success) focusMainHeading(shell);
		else if (revision === this.#revision) {
			const alert = this.shadowRoot?.querySelector('p');
			if (alert) alert.textContent = result.error?.message ?? 'Could not open the project.';
			await this.read();
		}
	}
}
attr({ mode: 'boolean' })(LoamProjectLinks.prototype, 'hidden');
LoamProjectLinks.define({ name: 'loam-project-links', template, styles: [quietButton, styles] });
