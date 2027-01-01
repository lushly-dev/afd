//! `file_save` (D275): the person saves a file an app gave them, where they choose. The page sends the bytes and a name
//! to suggest, as an app got them from someone else, such as a mail message. The operating system's own dialog asks the
//! person, and nothing is written unless they answer it. The page is never told the place.
//!
//! The name is a stranger's words, so [`suggested_name`] makes it a plain file name. The file is written whole beside
//! its place, marked as downloaded from the internet as a browser marks its downloads, and only then put in its place.
use crate::from_shell;
use icu_properties::props::{DefaultIgnorableCodePoint, GeneralCategory};
use icu_properties::{CodePointMapData, CodePointSetData};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use tauri::{AppHandle, Manager, Runtime, State};

/// The header that carries the suggested name, percent-encoded UTF-8, beside the file's bytes as the body.
pub const NAME_HEADER: &str = "Loam-File-Name";
/// Optional mounted instance id for the dialog title. It grants nothing.
pub const APP_HEADER: &str = "Loam-File-App";
/// The largest file, as the largest request the store takes: more than Gmail or iCloud delivers in a message.
pub const MAX_FILE: usize = 64 * 1024 * 1024;

pub const INVALID: &str = "FILE_SAVE_INVALID";
pub const TOO_LARGE: &str = "FILE_TOO_LARGE";
pub const BUSY: &str = "FILE_SAVE_BUSY";
pub const FAILED: &str = "FILE_SAVE_FAILED";

/// The longest suggested name, in bytes, which every file system Loam runs on takes.
const MOST_NAME: usize = 200;
/// The longest ending kept when a name is cut.
const MOST_ENDING: usize = 20;

/// Answers for the person, in tests: the place for a suggested name, or none when they cancel.
type Chooser = Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;

/// The one save that may ask the person at a time.
#[derive(Default)]
pub struct FileSaves {
    asking: AtomicBool,
    chooser: Option<Chooser>,
    /// Where the last file went, for the next dialog to open in: a message's files often go to one folder.
    folder: Mutex<Option<PathBuf>>,
}

impl FileSaves {
    /// Saves where `chooser` says and shows no dialog: for the IPC tests on Tauri's mock runtime.
    #[doc(hidden)]
    pub fn choosing(chooser: impl Fn(&str) -> Option<PathBuf> + Send + Sync + 'static) -> Self {
        Self {
            chooser: Some(Arc::new(chooser)),
            ..Self::default()
        }
    }

    /// The app's: the system's dialog. A debug build, which only tests run, saves in `LOAM_DESKTOP_TEST_SAVE_DIR`
    /// instead when it is set, since no test can answer that dialog on every platform.
    pub(crate) fn for_app() -> Self {
        #[cfg(debug_assertions)]
        if let Some(folder) = std::env::var_os("LOAM_DESKTOP_TEST_SAVE_DIR") {
            return Self::choosing(move |name| Some(Path::new(&folder).join(name)));
        }
        Self::default()
    }

    /// The folder of the last file saved, if any.
    fn last(&self) -> Option<PathBuf> {
        let folder = self.folder.lock().unwrap_or_else(PoisonError::into_inner);
        folder.clone()
    }

    fn remember(&self, place: &Path) {
        let mut folder = self.folder.lock().unwrap_or_else(PoisonError::into_inner);
        *folder = place.parent().map(Path::to_path_buf);
    }
}

/// Ends the asking when the call does, however it ends.
struct Asking<'a>(&'a AtomicBool);

impl Drop for Asking<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// `file_save`: the file's bytes as the body and [`NAME_HEADER`]. Answers whether the person saved it.
#[tauri::command]
pub(crate) async fn file_save<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    saves: State<'_, FileSaves>,
) -> Result<bool, String> {
    from_shell(&webview, &request)?;
    let name = request
        .headers()
        .get(NAME_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            percent_encoding::percent_decode_str(value)
                .decode_utf8()
                .ok()
        })
        .ok_or(INVALID)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(INVALID.into());
    };
    if bytes.len() > MAX_FILE {
        return Err(TOO_LARGE.into());
    }
    if saves.asking.swap(true, Ordering::SeqCst) {
        return Err(BUSY.into());
    }
    let _asking = Asking(&saves.asking);
    let name = suggested_name(&name);
    let place = match &saves.chooser {
        Some(chooser) => chooser(&name),
        None => {
            let instance = request
                .headers()
                .get(APP_HEADER)
                .and_then(|value| value.to_str().ok());
            ask(&app, &webview, name, instance, saves.last()).await?
        }
    };
    let Some(place) = place else {
        return Ok(false);
    };
    let bytes = bytes.clone();
    let to = place.clone();
    let written = tauri::async_runtime::spawn_blocking(move || write_marked(&to, &bytes))
        .await
        .map_err(|_| FAILED)?;
    // The error's words can hold the person's folder and the file's name: only its kind is logged.
    written.map_err(|error| {
        eprintln!("loam-desktop: a file was not saved: {:?}", error.kind());
        FAILED.to_string()
    })?;
    saves.remember(&place);
    Ok(true)
}

/// Attribute a mounted page to its deployment id. Native saves have no such header.
fn dialog_title(instance: Option<&str>) -> Option<String> {
    let id = instance?;
    if id.len() > 32
        || !id.as_bytes().first()?.is_ascii_lowercase()
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return None;
    }
    Some(format!("Save a file from {id}"))
}

/// The system's save dialog, over Loam's window: the place the person chose, or none when they cancelled. It opens in
/// `last`, or in Downloads: left to itself, Windows' opens in the folder Loam was started from.
async fn ask<R: Runtime>(
    app: &AppHandle<R>,
    webview: &tauri::Webview<R>,
    name: String,
    instance: Option<&str>,
    last: Option<PathBuf>,
) -> Result<Option<PathBuf>, String> {
    let mut dialog = rfd::FileDialog::new().set_parent(&webview.window());
    if let Some(title) = dialog_title(instance) {
        dialog = dialog.set_title(title);
    }
    if let Some(folder) = last.or_else(|| app.path().download_dir().ok()) {
        dialog = dialog.set_directory(folder);
    }
    // Windows' dialog leaves a name's ending out, so `invoice.pdf.exe` reads as a document: its type says it, as in a
    // browser. The other systems' dialogs get the name alone: on macOS a type would limit what the person may name it.
    #[cfg(windows)]
    if let Some(ending) = shown_ending(&name) {
        dialog = dialog
            .add_filter(
                format!("{} file (*.{ending})", ending.to_uppercase()),
                &[ending],
            )
            .add_filter("All files (*.*)", &["*"]);
    }
    let dialog = dialog.set_file_name(name);
    // As `setup_plugin_pick`'s: AppKit's panels run on the main thread, and the others must not hold it.
    #[cfg(target_os = "macos")]
    {
        let (answer, answered) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = answer.send(dialog.save_file());
        })
        .map_err(|_| FAILED)?;
        answered.await.map_err(|_| FAILED.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || dialog.save_file())
            .await
            .map_err(|_| FAILED.to_string())
    }
}

/// Writes `bytes` beside `place`, marks them, and puts them in `place`: a failure on the way leaves what was there.
fn write_marked(place: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_beside(place, |part| part.write_all(bytes))
}

fn write_beside(
    place: &Path,
    write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let folder = place
        .parent()
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".loam-").suffix(".part");
    // A saved file is an ordinary one: open to whom the person's umask says, not to its owner alone.
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o666));
    let mut part = builder.tempfile_in(folder)?;
    write(part.as_file_mut())?;
    // A drive that cannot hold the mark, such as a FAT memory card, still takes the file, as from a browser. On one that
    // can, a file without it is not saved.
    match mark_downloaded(part.path()) {
        Err(error) if holds_no_mark(&error) => {
            eprintln!("loam-desktop: a saved file is not marked: its drive holds no marks");
        }
        marked => marked?,
    }
    // A full drive may report a buffered write failure only when it has to commit the data.
    // On macOS Rust requests F_FULLFSYNC, which some network volumes do not support.
    // A normal fsync is enough to check for delayed errors before replacing the file.
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: part owns the open file for the duration of the call.
        if unsafe { libc::fsync(part.as_file().as_raw_fd()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    #[cfg(not(target_os = "macos"))]
    part.as_file().sync_all()?;
    part.persist(place).map_err(|error| error.error)?;
    Ok(())
}

/// Windows' mark of the web: SmartScreen, Office's Protected View and script hosts read it.
#[cfg(windows)]
fn mark_downloaded(path: &Path) -> std::io::Result<()> {
    let mut stream = path.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    std::fs::write(stream, "[ZoneTransfer]\r\nZoneId=3\r\n")
}

/// macOS' quarantine, which Gatekeeper reads: a download (`0081`), when and by which app.
#[cfg(target_os = "macos")]
fn mark_downloaded(path: &Path) -> std::io::Result<()> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    xattr::set(
        path,
        "com.apple.quarantine",
        format!("0081;{now:x};Loam;").as_bytes(),
    )
}

/// Linux has no such mark, and a new file there does not run until someone allows it.
#[cfg(not(any(windows, target_os = "macos")))]
fn mark_downloaded(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Whether `error` says that a file system has nowhere for the mark, rather than that this one failed.
fn holds_no_mark(error: &std::io::Error) -> bool {
    // Windows' answers for a stream on a drive without them: ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED,
    // ERROR_INVALID_PARAMETER and, from FAT and exFAT, ERROR_INVALID_NAME. macOS' ENOTSUP.
    let none: &[i32] = if cfg!(windows) {
        &[1, 50, 87, 123]
    } else {
        &[45]
    };
    error
        .raw_os_error()
        .is_some_and(|code| none.contains(&code))
}

/// A stranger's name as one plain file name, on every platform. It names no folder, stream, device or variable (Windows'
/// dialog reads `%TEMP%` as one, and `;` as the end of a type), hides none of its letters, is not hidden itself, and
/// keeps its real ending. The person may still change it in the dialog.
pub fn suggested_name(name: &str) -> String {
    let category = CodePointMapData::<GeneralCategory>::new();
    let unseen = CodePointSetData::new::<DefaultIgnorableCodePoint>();
    let shown: String = name
        .chars()
        .filter(|letter| {
            // Fillers and the empty braille pattern are letters that show nothing: enough of them push an ending out of
            // sight.
            letter.is_whitespace()
                || !(matches!(
                    category.get(*letter),
                    GeneralCategory::Control | GeneralCategory::Format
                ) || unseen.contains(*letter)
                    || *letter == '\u{2800}')
        })
        .map(|letter| match letter {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '%' | ';' => '_',
            letter => letter,
        })
        .collect();
    // Runs of spaces, which can push an ending out of sight, become one.
    let shown = shown.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut name = fitted(shown.trim_matches(|letter| matches!(letter, '.' | ' ')));
    if name.is_empty() {
        return "file".into();
    }
    if is_device(&name) {
        name.insert(0, '_');
    }
    // The shell acts on these as soon as their folder is shown, before anyone opens them.
    if acts_when_seen(&name) {
        name.push_str(".download");
    }
    name
}

/// The ending of `name` for Windows' dialog to show as its type. After a space it is no type but the end of a sentence,
/// which that dialog shows as it is, and would write twice as a type.
#[cfg(any(windows, test))]
fn shown_ending(name: &str) -> Option<&str> {
    let (_, ending) = name.rsplit_once('.')?;
    (!ending.is_empty() && !ending.contains(char::is_whitespace)).then_some(ending)
}

/// `name` within [`MOST_NAME`], its ending kept.
fn fitted(name: &str) -> String {
    if name.len() <= MOST_NAME {
        return name.into();
    }
    let (start, ending) = name.split_at(name.rfind('.').unwrap_or(name.len()));
    // What the start leaves is the ending's, so a sentence with an early full stop keeps its words.
    let room = MOST_NAME.saturating_sub(start.len()).max(MOST_ENDING);
    let mut ending = ending.to_string();
    if ending.len() > room {
        ending.truncate(ending.floor_char_boundary(room - 1));
        // One that was cut is no ending Windows knows: what is left of it could be, such as `.exe`.
        ending.push('_');
    }
    let start = &start[..start.floor_char_boundary(MOST_NAME - ending.len())];
    format!("{}{ending}", start.trim_end_matches(['.', ' ']))
}

/// Whether Windows reads `name` as a device, whatever its ending: `NUL`, `con.txt`, `LPT1`.
fn is_device(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    let stem = stem.to_ascii_uppercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix).is_some_and(|rest| {
            matches!(
                rest,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    };
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || numbered("COM")
        || numbered("LPT")
}

/// Whether Windows' shell acts on `name` when it shows the folder: a shortcut or a library can reach a server for its
/// icon, `desktop.ini` changes the folder, and an ending that is a class id opens as that class. The endings are those
/// Windows never shows, whatever the person's settings (`NeverShowExt`), and `local`.
fn acts_when_seen(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let ending = name.rsplit_once('.').map_or("", |(_, ending)| ending);
    name == "desktop.ini"
        || matches!(
            ending,
            "lnk"
                | "url"
                | "website"
                | "pif"
                | "appref-ms"
                | "scf"
                | "local"
                | "library-ms"
                | "searchconnector-ms"
                | "search-ms"
                | "accountpicture-ms"
                | "desklink"
                | "mapimail"
                | "mydocs"
                | "zfsendtotarget"
        )
        || (ending.starts_with('{') && ending.ends_with('}'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dialog_names_only_a_mounted_instance() {
        assert_eq!(
            dialog_title(Some("photos2")).as_deref(),
            Some("Save a file from photos2")
        );
        assert_eq!(dialog_title(None), None);
        for id in ["", "1app", "Photos", "a/b", "a\nb", &"a".repeat(33)] {
            assert_eq!(dialog_title(Some(id)), None);
        }
    }

    #[test]
    fn a_plain_name_is_kept() {
        for name in [
            "invoice.pdf",
            "Rechnung März 2026.pdf",
            "見積書.xlsx",
            "a (1) [final] & co.tar.gz",
        ] {
            assert_eq!(suggested_name(name), name);
        }
    }

    #[test]
    fn a_name_chooses_no_folder_stream_device_or_variable() {
        for (given, suggested) in [
            ("..\\..\\Startup\\run.bat", "_.._Startup_run.bat"),
            ("/etc/passwd", "_etc_passwd"),
            ("C:\\Windows\\x.dll", "C__Windows_x.dll"),
            ("photo.png:Zone.Identifier", "photo.png_Zone.Identifier"),
            ("%APPDATA%.exe", "_APPDATA_.exe"),
            ("nul", "_nul"),
            ("COM1.txt", "_COM1.txt"),
            ("lpt¹.log", "_lpt¹.log"),
            ("console.txt", "console.txt"),
        ] {
            assert_eq!(suggested_name(given), suggested, "{given:?}");
        }
    }

    #[test]
    fn a_name_hides_nothing_and_keeps_its_ending() {
        for (given, suggested) in [
            // Read right to left, the first ends in "exe.pdf".
            ("invoice\u{202e}fdp.exe", "invoicefdp.exe"),
            ("a\u{200b}b\r\n\u{0}c.txt", "ab c.txt"),
            (".bashrc", "bashrc"),
            ("report.pdf . .", "report.pdf"),
            // Letters that show nothing: a filler, an empty braille pattern, a joiner.
            ("a.pdf\u{3164}\u{3164}.exe", "a.pdf.exe"),
            ("a\u{2800}\u{34f}.txt", "a.txt"),
            ("\u{3164}", "file"),
            ("", "file"),
            (" .. ", "file"),
        ] {
            assert_eq!(suggested_name(given), suggested, "{given:?}");
        }
        let pushed = format!("invoice.pdf{}.exe", " ".repeat(300));
        assert_eq!(suggested_name(&pushed), "invoice.pdf .exe");
        let long = suggested_name(&format!("{}.pdf", "é".repeat(400)));
        assert!(long.ends_with("é.pdf") && long.len() <= MOST_NAME, "{long}");
        // A long ending that is cut does not become another.
        let cut = suggested_name(&format!("{}.exe{}", "a".repeat(196), "b".repeat(21)));
        assert!(cut.ends_with(&format!("a.exe{}_", "b".repeat(15))), "{cut}");
        assert!(cut.len() <= MOST_NAME, "{cut}");
        // Nor does a sentence with an early full stop lose its words.
        let sentence = suggested_name(&format!("Re. {}", "report ".repeat(40)));
        assert_eq!(sentence.len(), MOST_NAME, "{sentence}");
    }

    #[test]
    fn a_names_ending_is_the_type_the_dialog_shows() {
        for (given, ending) in [
            ("invoice.pdf.exe", Some("exe")),
            ("invoice.pdf .exe", Some("exe")),
            ("list.PDF", Some("PDF")),
            // As one type, not two.
            ("list.pdf;exe", Some("pdf_exe")),
            ("Invoice.lnk", Some("download")),
            ("README", None),
            ("Dr. Li", None),
        ] {
            assert_eq!(shown_ending(&suggested_name(given)), ending, "{given:?}");
        }
    }

    #[test]
    fn a_name_the_shell_would_act_on_gets_a_plain_ending() {
        for name in [
            "Invoice.lnk",
            "Invoice.URL",
            "x.scf",
            "x.pif",
            "x.website",
            "x.appref-ms",
            "x.accountpicture-ms",
            "x.desklink",
            "x.mapimail",
            "x.mydocs",
            "x.ZFSendToTarget",
            "desktop.ini",
            "photos.library-ms",
            "x.{645FF040-5081-101B-9F08-00AA002F954E}",
        ] {
            assert_eq!(suggested_name(name), format!("{name}.download"));
        }
        assert_eq!(suggested_name("settings.ini"), "settings.ini");
    }

    #[test]
    fn a_file_is_written_whole_marked_and_in_the_place_of_the_one_before() {
        let folder = crate::test_dir();
        let place = folder.path().join("list.csv");
        std::fs::write(&place, "an older and longer file").expect("the file before");
        write_marked(&place, b"a,b").expect("saved");
        assert_eq!(std::fs::read(&place).expect("the file"), b"a,b");
        // Nothing else is left beside it.
        assert_eq!(std::fs::read_dir(folder.path()).expect("list").count(), 1);
        #[cfg(windows)]
        {
            let mut stream = place.as_os_str().to_owned();
            stream.push(":Zone.Identifier");
            let mark = std::fs::read_to_string(stream).expect("the mark");
            assert_eq!(mark, "[ZoneTransfer]\r\nZoneId=3\r\n");
        }
        #[cfg(target_os = "macos")]
        {
            let mark = xattr::get(&place, "com.apple.quarantine")
                .expect("read")
                .expect("the mark");
            let mark = String::from_utf8(mark).expect("text");
            assert!(
                mark.starts_with("0081;") && mark.ends_with(";Loam;"),
                "{mark}"
            );
        }
    }

    #[test]
    fn a_full_drive_leaves_the_previous_file_and_no_part() {
        let folder = crate::test_dir();
        let place = folder.path().join("export.png");
        std::fs::write(&place, b"old").expect("original");
        let result = write_beside(&place, |part| {
            part.write_all(b"incomplete")?;
            Err(std::io::ErrorKind::StorageFull.into())
        });
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::StorageFull);
        assert_eq!(std::fs::read(&place).expect("original"), b"old");
        assert_eq!(std::fs::read_dir(folder.path()).expect("list").count(), 1);
    }

    #[test]
    fn a_save_that_fails_leaves_what_was_there() {
        let folder = crate::test_dir();
        // A folder stands where the file would go.
        let place = folder.path().join("taken");
        std::fs::create_dir(&place).expect("a folder");
        std::fs::write(place.join("kept.txt"), "kept").expect("a file in it");
        assert!(write_marked(&place, b"new").is_err());
        assert_eq!(
            std::fs::read_to_string(place.join("kept.txt")).expect("still there"),
            "kept"
        );
        assert_eq!(std::fs::read_dir(folder.path()).expect("list").count(), 1);
        assert!(write_marked(&folder.path().join("no/such/folder.txt"), b"new").is_err());
    }
}
