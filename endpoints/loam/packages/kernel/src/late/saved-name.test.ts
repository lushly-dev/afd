/**
 * #6471 (phase 5 specification, 9.3's amendment): the name of a file that an app's page asks Loam to save. It is safe on
 * every system, its ending fits its type, and a file that a computer runs when it is opened has none.
 */

import { describe, expect, it } from 'vitest';
import { NAME_BYTES, savedName } from './saved-name.js';

const nameOf = (uri: string, mimeType = 'image/png') => {
	const named = savedName(uri, mimeType);
	return 'name' in named ? named.name : named.why;
};
const refusedFor = (uri: string, mimeType: string) => {
	const named = savedName(uri, mimeType);
	expect(named, `${uri} as ${mimeType}`).toHaveProperty('why');
	return named as { why: string; suggestion: string };
};

describe('#6471: the name of a saved file', () => {
	it('is the last part of the URI, decoded, with no folder in it', () => {
		expect(nameOf('file:///icon.png')).toBe('icon.png');
		expect(nameOf('icon.png')).toBe('icon.png');
		expect(nameOf('file:///My%20icon%20%C3%A9.png')).toBe('My icon é.png');
		expect(nameOf('file:///a/b/icon.png?size=2#top')).toBe('icon.png');
		expect(nameOf('100%.png')).toBe('100%.png');
		for (const uri of [
			'../../etc/icon.png',
			'..\\..\\Startup\\icon.png',
			'file:///..%2F..%2Ficon.png',
			'file:///..%5C..%5Cicon.png',
			['D:', 'files', 'icon.png'].join('\\'),
		])
			expect(nameOf(uri), uri).toBe('icon.png');
	});

	it('has no character a person cannot see, and none that Windows bars', () => {
		// A right-to-left override shows `gnp.exe` as `exe.png`.
		expect(nameOf('ico\u202en\u200b\u0007\u2066.png')).toBe('icon.png');
		expect(nameOf('a\r\nb\tc.png')).toBe('a b c.png');
		expect(nameOf('a<b>:"|%3F*.png')).toBe('a-b------.png');
		expect(nameOf('icon.png:evil.png')).toBe('icon.png-evil.png');
		expect(nameOf('\ud800icon.png')).toBe('icon.png');
		// Letters that are drawn as nothing: between spaces, they would push the real ending out of sight.
		for (const letter of '\u200b\u2800\u3164\u115f\u1160\uffa0\u034f\ufe0f\u00ad\ufeff')
			expect(
				nameOf(`invoice.pdf${` ${letter}`.repeat(20)}x.png`),
				letter.charCodeAt(0).toString(16)
			).toBe('invoice.pdf x.png');
	});

	it('has no dot or space at either end, and is no device of Windows', () => {
		expect(nameOf('  ..icon.png. . ')).toBe('icon.png');
		expect(nameOf('icon . .png')).toBe('icon.png');
		expect(nameOf('.png')).toBe('png.png');
		for (const uri of ['', '...', 'file:///', '%20']) expect(nameOf(uri), uri).toBe('file.png');
		expect(nameOf('con.png')).toBe('_con.png');
		expect(nameOf('CON')).toBe('_CON.png');
		expect(nameOf('lpt1.tar.png')).toBe('_lpt1.tar.png');
		expect(nameOf('COM².png')).toBe('_COM².png');
		expect(nameOf('nul .png')).toBe('_nul.png');
		expect(nameOf('console.png')).toBe('console.png');
	});

	it('is short enough for every system, keeps its ending and splits no character', () => {
		for (const letter of ['a', 'é', '漢', '😀']) {
			const name = nameOf(`${letter.repeat(400)}.png`);
			expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(NAME_BYTES);
			expect(new TextEncoder().encode(name).length).toBeGreaterThan(NAME_BYTES - 5);
			expect(name).toMatch(/^(a+|é+|漢+|(😀)+)\.png$/u);
		}
	});

	it('ends as its type does: given where there is none, refused where it says another', () => {
		expect(nameOf('icon')).toBe('icon.png');
		expect(nameOf('Report v1.2', 'application/pdf')).toBe('Report v1.2.pdf');
		expect(nameOf('photo.JPG', 'image/jpeg')).toBe('photo.JPG');
		expect(nameOf('photo.jpeg', 'image/jpeg')).toBe('photo.jpeg');
		expect(nameOf('icon.svg', 'image/svg+xml')).toBe('icon.svg');
		expect(nameOf('take.wav', 'audio/wav')).toBe('take.wav');
		expect(nameOf('readme', 'text/plain')).toBe('readme.txt');
		expect(nameOf('index.ts', 'text/plain')).toBe('index.ts');
		expect(nameOf('drawing.blend', 'application/octet-stream')).toBe('drawing.blend');
		expect(nameOf('photo.png', 'application/octet-stream')).toBe('photo.png');
		expect(nameOf('part.step', 'model/step')).toBe('part.step');
		expect(refusedFor('photo.jpg', 'image/png')).toEqual({
			why: 'The name of “photo.jpg” does not fit its type, image/png',
			suggestion: 'End the name with .png, or give the type of what it holds',
		});
		refusedFor('song.mp3', 'text/plain');
		refusedFor('photo.png', 'audio/x-other');
		expect(refusedFor('data', 'application/octet-stream').why).toBe(
			'The name of “data” has no ending that says what it is'
		);
	});

	it('keeps an ending Loam does not know where the type says only how the file is written', () => {
		for (const [uri, type] of [
			['route.gpx', 'application/xml'],
			['song.musicxml', 'text/xml'],
			['sketch.excalidraw', 'application/json'],
			['wave.lottie', 'application/zip'],
			['theme.VSTheme', 'application/x-zip-compressed'],
			['a.svg', 'application/xml'],
			['scene.gltf', 'application/json'],
			['song.m4a', 'video/mp4'],
			['Inter.ttf', 'application/x-font-ttf'],
			['Inter.woff2', 'application/font-woff2'],
			['Inter.woff', 'application/font-woff'],
			['Inter.ttf', 'application/font-sfnt'],
			['Inter.otf', 'application/x-font-opentype'],
			['Inter.otf', 'application/vnd.ms-opentype'],
			['a.svg', 'application/svg+xml'],
		] as const)
			expect(nameOf(uri, type), type).toBe(uri);
		// A number at the end is a version, and a known ending or one that runs is what it was.
		expect(nameOf('data v1.2', 'application/json')).toBe('data v1.2.json');
		expect(nameOf('sketch.excalidraw')).toBe('sketch.excalidraw.png');
		refusedFor('photo.png', 'application/json');
		for (const uri of ['a.jar', 'a.xhtml', 'a.xsl', 'a.docm', 'a.vsix'])
			for (const type of ['application/zip', 'application/xml', 'application/json'])
				expect(refusedFor(uri, type).why).toMatch(/a computer runs/);
	});

	it('refuses the names that a computer acts on when it shows their folder', () => {
		for (const uri of [
			'desktop.ini',
			'Desktop.INI',
			' desktop.ini. ',
			'desk\u200btop.ini',
			'thumbs.db',
		])
			for (const type of ['text/plain', 'application/octet-stream'])
				expect(refusedFor(uri, type).suggestion, uri).toBe('Give the file another name');
		refusedFor('autorun.inf', 'text/plain');
		expect(nameOf('settings.ini', 'text/plain')).toBe('settings.ini');
	});

	it('names what to save in place of an Office file from before 2007', () => {
		for (const [ending, newer] of [
			['doc', 'docx'],
			['wbk', 'docx'],
			['xls', 'xlsx'],
			['xlw', 'xlsx'],
			['ppt', 'pptx'],
		])
			expect(refusedFor(`report.${ending}`, 'application/octet-stream').suggestion).toBe(
				`Save it as .${newer}, which holds no macros`
			);
		// Graphviz gives a graph the ending that Word gives a template.
		expect(refusedFor('graph.dot', 'text/vnd.graphviz').suggestion).toBe(
			'Save it as .docx, which holds no macros, or a graph as .gv'
		);
		expect(nameOf('graph.gv', 'text/vnd.graphviz')).toBe('graph.gv');
	});

	it('refuses a file that a computer runs when it is opened, by its ending or its type', () => {
		for (const ending of (
			'exe EXE com scr bat cmd ps1 vbs js jse wsf hta msi msix appx reg lnk url jar cpl chm iso img vhd ' +
			'dmg pkg app command sh py desktop webloc AppImage deb rpm apk docm xlsm library-ms settingcontent-ms ' +
			'html htm xhtml mht svgz xsl shtm doc xls ppt wll vsdm vsto msu ppkg wsb sparseimage toast vmdk ftploc mam maq ' +
			'local desklink mapimail vsix mcpb dot wbk xlw ppa webarchive'
		).split(' '))
			for (const type of ['application/octet-stream', 'text/plain', 'image/png'])
				expect(refusedFor(`setup.${ending}`, type).why, `${ending} ${type}`).toBe(
					`Loam does not save “setup.${ending}”, since a computer runs such a file when it is opened`
				);
		for (const type of [
			'text/html',
			'application/xhtml+xml',
			'text/javascript',
			'application/x-msdownload',
			'application/x-msi',
			'application/x-sh',
			'application/java-archive',
			'application/vnd.microsoft.portable-executable',
		])
			expect(refusedFor('setup.txt', type).suggestion).toBe(
				'Save it in another format, or put it in a zip file and save that'
			);
		// What hides the ending does not help.
		for (const uri of [
			'icon.png.exe',
			'icon.exe.',
			'icon.exe ',
			'icon.ex\u200be',
			'icon.e%78e',
			'icon.png\u202e.exe',
			'icon.png%00.exe',
		])
			expect(refusedFor(uri, 'application/octet-stream').why, uri).toMatch(/a computer runs/);
	});

	it('gives a name that stays as it is when it is given back', () => {
		for (const uri of [
			// Cut short, it ends where another ending was.
			`${'x'.repeat(NAME_BYTES - 8)}.exe${'y'.repeat(40)}.png`,
			`${'x'.repeat(NAME_BYTES - 5)}. . . .png`,
			'. .png',
			'con .png',
			`${'é'.repeat(400)}.png`,
		]) {
			const name = nameOf(uri);
			expect(name, uri).toMatch(/\.png$/);
			expect(savedName(name, 'image/png')).toEqual({ name });
		}
	});

	it('takes a moment for the longest URI, whatever is in it', () => {
		const start = performance.now();
		for (const part of [
			'.',
			' ',
			'. ',
			'a.',
			'%',
			'%20',
			'/',
			'\\',
			'\u200b',
			' \u200b',
			'-',
			'漢',
		])
			for (const end of ['', '.png', 'x'])
				savedName(`${part.repeat(Math.floor(2_000 / part.length))}${end}`, 'image/png');
		expect(performance.now() - start).toBeLessThan(2_000);
	});
});
