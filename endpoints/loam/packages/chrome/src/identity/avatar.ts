/**
 * @fileoverview What a person's avatar shows in the page ([#2774], `docs/phases/3-identity/remote-avatars.md`): their
 * initials always, and a picture over them only from a source the shell's `img-src 'self' data:` already allows, so a
 * remote URL never reaches the network and never shows broken. The hosted server's import serves a checked copy from
 * its own origin (`/loam/avatar/:userId?v=<hash>`); any other remote `image` or failed load falls back to initials,
 * as the phase 3 specification's 5.4 says. Used by the account menu and the account section's members tab.
 *
 * [#2774]: https://github.com/lushly-dev/afd/issues/2774
 */

/** An avatar to draw: the initials, and a picture to lay over them if one may load. */
export interface AvatarView {
	/** One or two letters or numbers, upper case in the person's own script, or `?`. */
	initials: string;
	/** The import's route on this origin or a raster `data:` URL; absent when the picture may not load. */
	src?: string;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** A grapheme that starts with a letter (not a modifier letter such as `ʼ`) or a number, not a keycap emoji (`1️⃣`). */
const initial = (segment: string): boolean =>
	/^[\p{L}\p{N}]/u.test(segment) && !/^\p{Lm}/u.test(segment) && !segment.includes('\u20e3');

/**
 * The first grapheme of `word` that is a letter or a number, upper-cased the same in every locale, and one grapheme
 * still: a combining mark stays with its letter, and a letter whose upper case is two (`ß`, `ﬁ`) gives the first.
 */
function lead(word: string): string {
	for (const { segment } of segmenter.segment(word)) {
		if (!initial(segment)) continue;
		for (const upper of segmenter.segment(segment.toUpperCase()))
			if (initial(upper.segment)) return upper.segment;
	}
	return '';
}

/**
 * A person's initials: the first letter of the first and the last word of their name, or the first letter of their
 * email's local part when the name gives none, or `?`.
 */
export function avatarInitials(name: string | undefined, email: string | undefined): string {
	// `/update-user` checks no type, so a stored name may be anything: only a string is read.
	const text = (value: unknown): string => (typeof value === 'string' ? value : '');
	const words = text(name)
		.trim()
		.split(/\s+/u)
		.map(lead)
		.filter((letter) => letter !== '');
	if (words.length > 0)
		return words.length === 1 ? (words[0] as string) : `${words[0]}${words.at(-1)}`;
	return lead(text(email).split('@')[0] ?? '') || '?';
}

const RASTER_DATA = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/**
 * The import's route on this origin, under any base path: `<base_path><identity path>/loam/avatar/<user id>`, with
 * its `?v=<hash>`. No segment starts with a dot, so none is `.` or `..`.
 */
const AVATAR_PATH =
	/^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*\/loam\/avatar\/[A-Za-z0-9_-]+(?:\?v=[A-Za-z0-9]+)?$/;

/**
 * Whether `image` may load under `img-src 'self' data:` as a picture of a person: the import's route
 * ({@link AVATAR_PATH}), not any path on this origin, since a member who chose the path would have every viewer's
 * browser send a credentialed request to it; or a base64 PNG, JPEG, GIF or WebP `data:` URL. Any control character
 * or space is refused first: a browser drops a tab or newline from a URL, so `/<tab>/host` is `//host`.
 */
function loadable(image: string): boolean {
	if (/[\s\p{Cc}]/u.test(image)) return false;
	return AVATAR_PATH.test(image) || RASTER_DATA.test(image);
}

/** What a person's avatar shows: initials always, and their image over them only if {@link loadable}. */
export function avatarOf(person: {
	name?: string;
	email?: string;
	image?: string | null;
}): AvatarView {
	const initials = avatarInitials(person.name, person.email);
	// `/update-user` checks no type, so a stored `image` may be anything: only a string is read.
	const image = typeof person.image === 'string' ? person.image.trim() : '';
	return image && loadable(image) ? { initials, src: image } : { initials };
}

/** Constructable styles for `.avatar` and `.avatar-img`, tokens only; shared by account menu and members tab. */
const AVATAR_STYLES = `
	.avatar {
		position: relative;
		display: inline-grid;
		place-items: center;
		flex-shrink: 0;
		inline-size: var(--violet-size-target-natural);
		block-size: var(--violet-size-target-natural);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-round);
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-weight-semibold);
		overflow: hidden;
	}
	.avatar.compact {
		inline-size: var(--violet-size-target-compact);
		block-size: var(--violet-size-target-compact);
	}
	.avatar-row {
		display: flex;
		align-items: center;
		gap: var(--violet-space-inline-tight);
	}
	.avatar-row-text {
		display: grid;
		min-inline-size: 0;
	}
	.avatar-img {
		position: absolute;
		inset: 0;
		inline-size: 100%;
		block-size: 100%;
		object-fit: cover;
		background: var(--violet-color-surface-subtle);
	}
	@media (forced-colors: active) {
		.avatar {
			background: Canvas;
			color: CanvasText;
			border-color: CanvasText;
		}
	}
`;

let avatarSheet: CSSStyleSheet | undefined;

/** Adopt {@link AVATAR_STYLES} once onto `root` so any shadow host renders `.avatar` consistently. */
export function adoptAvatarStyles(root: ShadowRoot | null): void {
	if (!root) return;
	if (!avatarSheet) {
		avatarSheet = new CSSStyleSheet();
		avatarSheet.replaceSync(AVATAR_STYLES);
	}
	if (!root.adoptedStyleSheets.includes(avatarSheet)) {
		root.adoptedStyleSheets = [...root.adoptedStyleSheets, avatarSheet];
	}
}

/**
 * Build an avatar element for `person`: their initials always, and a picture over them only when
 * {@link avatarOf} admits it. A picture that fails to load removes itself, leaving the initials.
 */
export function avatarElement(
	doc: Document,
	person: { name?: string; email?: string; image?: string | null },
	options: { compact?: boolean } = {}
): HTMLElement {
	const { initials, src } = avatarOf(person);
	const wrap = doc.createElement('span');
	wrap.className = options.compact ? 'avatar compact' : 'avatar';
	wrap.setAttribute('aria-hidden', 'true');
	const text = doc.createElement('span');
	text.className = 'avatar-initials';
	text.textContent = initials;
	wrap.append(text);
	if (src) {
		const img = doc.createElement('img');
		img.className = 'avatar-img';
		img.alt = '';
		img.decoding = 'async';
		img.referrerPolicy = 'no-referrer';
		img.addEventListener('error', () => img.remove(), { once: true });
		img.src = src;
		wrap.append(img);
	}
	return wrap;
}

/** Adopt avatar styles, fill `container` with workspace/name/email and prepend the person's avatar. */
export function prependAvatar(
	root: ShadowRoot | null,
	container: HTMLElement,
	person: { name?: string; email?: string; image?: string | null }
): void {
	adoptAvatarStyles(root);
	const doc = container.ownerDocument;
	const text = doc.createElement('span');
	text.className = 'avatar-row-text';
	text.append(...container.childNodes);
	for (const [field, value] of [
		['name', person.name],
		['email', person.email],
	] as const) {
		if (!value) continue;
		const part = doc.createElement('span');
		part.className = field;
		part.textContent = value;
		text.append(part);
	}
	container.classList.add('avatar-row');
	container.append(avatarElement(doc, person), text);
}
