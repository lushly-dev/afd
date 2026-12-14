/**
 * #2774's acceptance cases in the page (`docs/phases/3-identity/remote-avatars.md`, A4 and A5), on local fixtures:
 * initials for every person, and a picture only from a source the shell's policy already lets load.
 */

import { describe, expect, it } from 'vitest';
import { avatarInitials, avatarOf } from './avatar.js';

describe('#2774 A4: initials', () => {
	it.each([
		['Bea Adams', 'bea@example.com', 'BA'],
		['  bea   van der adams ', 'bea@example.com', 'BA'],
		['Cho', 'cho@example.com', 'C'],
		['Émile Zola', undefined, 'ÉZ'],
		['émile zola', undefined, 'ÉZ'],
		['Łukasz Ćwik', undefined, 'ŁĆ'],
		['Σοφία Παππά', undefined, 'ΣΠ'],
		['李 小龍', undefined, '李小'],
		['(Bea) Adams-Smith', undefined, 'BA'],
		['ıris', undefined, 'I'],
		['ßen Müller', undefined, 'SM'],
		['ﬁona Smith', undefined, 'FS'],
		['ŉ x', undefined, 'NX'],
		['1️⃣ Bea', undefined, 'B'],
		['42 Club', undefined, '4C'],
		['', 'dana.lee@example.com', 'D'],
		[undefined, '_x@example.com', 'X'],
		['🙂 🙂', 'eve@example.com', 'E'],
		['   ', '', '?'],
		[undefined, undefined, '?'],
		[42 as unknown as string, { at: 1 } as unknown as string, '?'],
	])('%j with %j is %j', (name, email, initials) => {
		expect(avatarInitials(name, email)).toBe(initials);
	});
});

describe('#2774 A5: which image may load', () => {
	const bea = { name: 'Bea Adams', email: 'bea@example.com' };

	it.each([
		'/api/auth/loam/avatar/u_bea?v=3f2a',
		'/loam/avatar/u_bea',
		'data:image/png;base64,iVBORw0KGgo=',
		'data:image/webp;base64,UklGRg==',
	])('draws %s over the initials', (image) => {
		expect(avatarOf({ ...bea, image })).toEqual({ initials: 'BA', src: image });
	});

	it.each([
		null,
		undefined,
		'',
		'   ',
		'https://lh3.googleusercontent.com/a/abc=s96-c',
		'http://avatars.example.com/me.png',
		'//avatars.example.com/me.png',
		'/\\avatars.example.com/me.png',
		'/loam/avatar\\..\\x',
		'javascript:alert(1)',
		'data:image/svg+xml;base64,PHN2Zz4=',
		'data:image/png,not-base64',
		'data:text/html;base64,PGh0bWw+',
		'data:image/png;base64,iVBOR w0K',
		'blob:https://acme.example/1',
		'loam/avatar/u_bea',
		'/identity/sign-out',
		'/api/auth/loam/avatar/u_bea/extra',
		'/../loam/avatar/u_bea',
		'/api/./loam/avatar/u_bea',
		'/loam/avatar/u_bea?v=1&next=/x',
		'/loam/avatar/',
		42,
		{ src: '/loam/avatar/u_bea' },
		'/\t/evil.example/x.png',
		'/\n/evil.example/x.png',
		'/\r/evil.example/x.png',
		'/loam/avatar/u bea',
	])('shows only the initials for %j', (image) => {
		expect(avatarOf({ ...bea, image: image as string })).toEqual({ initials: 'BA' });
	});
});
