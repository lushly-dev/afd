/**
 * @fileoverview The name and the type of a file that an app's page asks Loam to save (phase 5 specification, 9.3's amendment
 * for #6471). The page is untrusted, and the file ends up where a double click opens it. So the name is made safe for every
 * system, its ending fits its type, and a file that a computer runs when it is opened is refused.
 */

/** The bytes of a name, as UTF-8: every file system takes 255, and the browser may add ` (1)`. */
export const NAME_BYTES = 150;
/** The type of bytes that say nothing of themselves, whose ending alone tells what they are. */
export const PLAIN_BYTES = 'application/octet-stream';

/** What each type is called at the end of a file's name, the first where the name has none that fits. */
const ENDINGS: Readonly<Record<string, string>> = {
	'image/png': 'png',
	'image/jpeg': 'jpg jpeg jfif',
	'image/gif': 'gif',
	'image/webp': 'webp',
	'image/avif': 'avif',
	'image/svg+xml': 'svg',
	'application/svg+xml': 'svg',
	'application/mathml+xml': 'mml',
	'image/bmp': 'bmp',
	'image/tiff': 'tif tiff',
	'image/heic': 'heic heif',
	'image/x-icon': 'ico',
	'image/vnd.microsoft.icon': 'ico',
	'audio/wav': 'wav',
	'audio/x-wav': 'wav',
	'audio/wave': 'wav',
	'audio/vnd.wave': 'wav',
	'audio/mpeg': 'mp3',
	'audio/mp4': 'm4a mp4',
	'audio/aac': 'aac',
	'audio/flac': 'flac',
	'audio/x-flac': 'flac',
	'audio/ogg': 'ogg oga opus',
	'audio/webm': 'weba webm',
	'audio/aiff': 'aif aiff',
	'audio/x-aiff': 'aif aiff',
	'audio/midi': 'mid midi',
	'video/mp4': 'mp4 m4v m4a',
	'video/webm': 'webm',
	'video/quicktime': 'mov',
	'video/x-matroska': 'mkv',
	'font/ttf': 'ttf',
	'font/otf': 'otf',
	'font/sfnt': 'ttf otf',
	'font/woff': 'woff',
	'font/woff2': 'woff2',
	// The names fonts had before those, which many programs still give.
	'application/x-font-ttf': 'ttf',
	'application/x-font-otf': 'otf',
	'application/x-font-opentype': 'otf',
	'application/vnd.ms-opentype': 'otf ttf',
	'application/font-sfnt': 'ttf otf',
	'application/font-woff': 'woff',
	'application/x-font-woff': 'woff',
	'application/font-woff2': 'woff2',
	'font/collection': 'ttc otc',
	'text/csv': 'csv',
	'text/tab-separated-values': 'tsv tab',
	'text/markdown': 'md markdown',
	'text/css': 'css',
	'text/calendar': 'ics',
	'text/vcard': 'vcf',
	'text/vtt': 'vtt',
	'text/xml': 'xml svg mml',
	'application/xml': 'xml svg mml',
	'application/json': 'json geojson webmanifest map ipynb gltf',
	'application/pdf': 'pdf',
	'application/rtf': 'rtf',
	'application/epub+zip': 'epub',
	'application/zip': 'zip',
	'application/x-zip-compressed': 'zip',
	'application/gzip': 'gz tgz',
	'application/x-tar': 'tar',
	'application/x-7z-compressed': '7z',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
	'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
	'model/gltf-binary': 'glb',
	'model/gltf+json': 'gltf',
	'model/stl': 'stl',
	'model/obj': 'obj',
	'model/3mf': '3mf',
	'text/plain': 'txt',
};

/**
 * Endings that a computer runs, installs or follows when the file is opened: programs, scripts, installers, disk images,
 * shortcuts, settings it takes over, Office files with macros, and pages a browser runs. An SVG and an XML file are no part
 * of it: one with no code in it is saved (`page-save.ts`). A compressed SVG is, since nobody looks into it.
 */
const RUNS = new Set(
	// Office's from before 2007 may hold macros, and their endings don't say so. Safari's archive is a page.
	(
		'doc dot wbk xls xlt xlw ppt pps ppa webarchive ' +
		'exe com pif scr bat cmd btm ps1 ps1xml ps2 ps2xml psc1 psc2 psd1 psm1 msh msh1 msh2 mshxml msh1xml msh2xml ' +
		'vb vbe vbs vbp js jse mjs cjs ws wsf wsc wsh sct shb shs hta cpl msc jar jnlp class dll ocx sys drv vxd so dylib ' +
		'msi msp mst msu msix msixbundle appx appxbundle appinstaller application gadget xap xbap xpi crx vsix mcpb dxt oxt air ' +
		'app dmg sparseimage toast pkg mpkg ppkg iso img vhd vhdx vmdk wim cab deb rpm snap flatpak flatpakref appimage run apk aab ipa ' +
		'sh bash zsh fish csh tcsh ksh command tool terminal workflow action scpt scptd applescript osascript ' +
		'py pyc pyo pyw pyz pyzw rb pl php lua tcl ahk au3 elf out ' +
		'lnk url webloc desktop website inetloc fileloc ftploc scf rdp reg inf ins isp its job wsb grp prf udl ' +
		'mobileconfig provisionprofile crt cer der diagcab diagcfg diagpkg theme themepack deskthemepack local desklink mapimail mydocs zfsendtotarget ' +
		'chm hlp swf iqy oqy rqy dqy slk xll wll vsto xla xlam xlm xlsm xltm xlsb docm dotm pptm potm ppam ppsm sldm vsdm vssm vstm ' +
		'ade adp accda accde accdr mda mdb mde mdt mdw mdz mam maq ' +
		'htm html xhtm xhtml xht shtm shtml mht mhtml xsl xslt svgz asp aspx'
	).split(' ')
);
/** Windows' own files that open something else, as `.library-ms` and `.settingcontent-ms`. */
const RUNS_MS = /-ms$/;
/** The types of the same, whatever the name ends in. */
const RUNS_TYPE =
	/html|(java|ecma|vb|live)script|^application\/(x-(ms-?dos|msdownload|msi|sh$|csh$|bat|executable|elf|mach-binary|dosexec|apple-diskimage)|vnd\.(microsoft\.portable-executable|android\.package-archive|debian)|java-|x-java-|hta)/;

/** What to save in place of an Office file from before 2007. */
const NEWER: Readonly<Record<string, string>> = {
	doc: 'docx',
	dot: 'docx',
	wbk: 'docx',
	xls: 'xlsx',
	xlt: 'xlsx',
	xlw: 'xlsx',
	ppt: 'pptx',
	pps: 'pptx',
};
/** Whole names that Windows and macOS act on when they show the folder a file is in. */
const FOLDERS = /^(desktop\.ini|thumbs\.db|ehthumbs\.db|autorun\.inf|folder\.htt)$/i;
/** The types that say how a file is written and not what it is: its name may say that, as `route.gpx` and `song.musicxml`. */
const WRITTEN = /^(application|text)\/(xml|json|zip|x-zip-compressed)$/;

/** Names Windows keeps for devices, with any ending: `con.png` opens the console. */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|(com|lpt)[0-9¹²³])\s*(\.|$)/i;
/** What ends a line or a word in a name, and is a space in it. */
const BREAKS = /[\t-\r\u0085\u2028\u2029]/g;
/** What no name shows: control and format characters, those that turn the direction of text among them, halves of a pair,
 * and the letters that are drawn as nothing, such as Hangul's fillers and Braille's blank. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** What Windows refuses in a name, a stream's `:` among it. */
const BARRED = /[<>:"|?*]/g;
const ENDING = /\.([a-z0-9][a-z0-9_+-]{0,31})$/i;
/** The types whose endings are known to be of another sort than text or data. */
const MEDIA = /^(image|audio|video|font)\//;

/** Why a file is not saved, and what its app can do about it. */
export interface NotSavedV1 {
	why: string;
	suggestion: string;
}

const utf8 = (text: string) => new TextEncoder().encode(text).length;

/** The last part of a `uri`, as text: it names the file (MCP Apps, `ui/download-file`). */
function lastPart(uri: string): string {
	let part = (uri.split(/[?#]/, 1)[0] as string).replace(/^.*[\\/]/s, '');
	try {
		part = decodeURIComponent(part);
	} catch {
		// Not encoded as a URI is, as `100%.png`: taken as it is.
	}
	// Decoded, it may hold a folder again.
	return part.replace(/^.*[\\/]/s, '');
}

/** `base` cut to what is left of {@link NAME_BYTES} beside `ending`, between two characters. */
function cut(base: string, ending: string): string {
	let room = NAME_BYTES - utf8(ending);
	let kept = '';
	for (const char of base) {
		room -= utf8(char);
		if (room < 0) break;
		kept += char;
	}
	return kept;
}

/**
 * The name to save a file by, or why it is not saved. `uri` and `mimeType` are as the page gave them, the type in lower case
 * with no parameters. The name has no folder, no character a person can't see, none that Windows bars or keeps, no dot or
 * space at either end, at most {@link NAME_BYTES} bytes, and an ending that fits the type.
 */
export function savedName(uri: string, mimeType: string): { name: string } | NotSavedV1 {
	const trimmed = lastPart(uri)
		.normalize('NFC')
		.replace(BREAKS, ' ')
		.replace(UNSEEN, '')
		// After those, or spaces with one between each two would push a name's real ending out of sight.
		.replace(/\s+/g, ' ')
		.replace(BARRED, '-')
		.replace(/^[. ]+|[. ]+$/g, '');
	const own = ENDINGS[mimeType]?.split(' ');
	const said = ENDING.exec(trimmed)?.[1];
	const ending = said?.toLowerCase();
	const shown = `“${cut(trimmed, '') || 'the file'}”`;
	if (RUNS_TYPE.test(mimeType) || (ending && (RUNS.has(ending) || RUNS_MS.test(ending))))
		return {
			why: `Loam does not save ${shown}, since a computer runs such a file when it is opened`,
			suggestion:
				ending && NEWER[ending]
					? `Save it as .${NEWER[ending]}, which holds no macros${ending === 'dot' ? ', or a graph as .gv' : ''}`
					: 'Save it in another format, or put it in a zip file and save that',
		};
	/** The types that a file of this ending has, where Loam knows any. */
	const known = ending
		? Object.keys(ENDINGS).filter((type) => ENDINGS[type]?.split(' ').includes(ending))
		: [];
	let base = trimmed;
	let last = '';
	if (own === undefined || mimeType === 'text/plain') {
		// A type that says little: its name says what it is.
		if (!said && own === undefined)
			return {
				why: `The name of ${shown} has no ending that says what it is`,
				suggestion: `End the name as files of the type ${mimeType} do`,
			};
		const media = known.filter((type) => MEDIA.test(type));
		if (mimeType !== PLAIN_BYTES && media.length > 0 && media.every(otherThan(mimeType)))
			return misfit(shown, mimeType);
		last = said ? `.${said}` : '.txt';
	} else if (ending && own.includes(ending)) last = `.${said}`;
	// `photo.jpg` with the type of a PNG is one or the other. `v1.2` with the type of a PDF only has no ending yet.
	else if (known.length > 0) return misfit(shown, mimeType, own[0]);
	else if (ending && WRITTEN.test(mimeType) && /[a-z]/.test(ending)) last = `.${said}`;
	else last = `.${own[0]}`;
	if (said && last === `.${said}`) base = base.slice(0, -last.length);
	base = base.replace(/[. ]+$/, '') || 'file';
	if (DEVICE.test(`${base}${last}`)) base = `_${base}`;
	const name = `${cut(base, last).replace(/[. ]+$/, '')}${last}`;
	if (FOLDERS.test(name))
		return {
			why: `Loam does not save ${shown}, since a computer acts on a file of that name by itself`,
			suggestion: 'Give the file another name',
		};
	return { name };
}

const otherThan = (mimeType: string) => (type: string) =>
	type.split('/')[0] !== mimeType.split('/')[0];

const misfit = (shown: string, mimeType: string, ending?: string): NotSavedV1 => ({
	why: `The name of ${shown} does not fit its type, ${mimeType}`,
	suggestion: ending
		? `End the name with .${ending}, or give the type of what it holds`
		: 'Give the type of what it holds',
});
