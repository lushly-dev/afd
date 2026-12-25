//! Secrets in Windows Credential Manager, through the calls that keep them.
//!
//! Each is a generic credential of the user this process runs as, kept on
//! this computer and never roamed. Its secret is stored as UTF-16LE, as
//! Windows stores a typed password and as Loam's desktop host stores its keys.
#![allow(unsafe_code)]

use std::io;
use std::ptr::null_mut;
use std::sync::atomic::{Ordering, compiler_fence};

use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
use windows_sys::Win32::Security::Credentials::{
    CRED_MAX_CREDENTIAL_BLOB_SIZE, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW,
    CredDeleteW, CredFree, CredReadW, CredWriteW,
};

/// The secret kept under `name`, if there is one. Windows compares names
/// without regard to case.
///
/// # Errors
/// When Windows refuses, as it does in a session with no sign-in of its own
/// (a remote shell, for example), or when what is kept is not text.
pub fn read_credential(name: &str) -> io::Result<Option<String>> {
    let name = wide(name)?;
    let mut found: *mut CREDENTIALW = null_mut();
    // SAFETY: `name` ends in a NUL and outlives the call, and `found` is written only when the call
    // succeeds.
    if unsafe { CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) } == 0 {
        return match io::Error::last_os_error() {
            error if is_not_found(&error) => Ok(None),
            error => Err(error),
        };
    }
    // Windows sets it whenever the call succeeds. It cannot change from here on, so the check holds
    // for the read below, and CodeQL can see that it does.
    let found = found;
    if found.is_null() {
        return Ok(None);
    }
    // SAFETY: the call succeeded, so `found` points at a credential whose blob holds
    // `CredentialBlobSize` bytes. Both are this program's until `CredFree`, called once, after the copy.
    let (mut units, whole) = unsafe {
        let credential = &*found;
        let blob: &mut [u8] = if credential.CredentialBlob.is_null() {
            &mut []
        } else {
            std::slice::from_raw_parts_mut(
                credential.CredentialBlob,
                credential.CredentialBlobSize as usize,
            )
        };
        let (pairs, rest) = blob.as_chunks::<2>();
        let units: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
        let whole = rest.is_empty();
        clear(blob);
        CredFree(found.cast());
        (units, whole)
    };
    let secret = String::from_utf16(&units);
    clear(&mut units);
    match secret {
        Ok(secret) if whole => Ok(Some(secret)),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the credential does not hold text",
        )),
    }
}

/// Writes over a copy of a secret before its memory is given back.
fn clear<T: Copy + Default>(copy: &mut [T]) {
    for place in copy {
        // SAFETY: `place` is a reference to a value that is the caller's to write.
        unsafe { std::ptr::write_volatile(place, T::default()) };
    }
    compiler_fence(Ordering::SeqCst);
}

/// Keeps `secret` under `name`, in place of what was there. Credential
/// Manager shows `user` beside it.
///
/// # Errors
/// When the secret is longer than Windows keeps (2,560 bytes of UTF-16), or
/// when Windows refuses.
pub fn write_credential(name: &str, user: &str, secret: &str) -> io::Result<()> {
    let (mut name, mut user) = (wide(name)?, wide(user)?);
    let size = u32::try_from(secret.encode_utf16().count() * 2)
        .ok()
        .filter(|size| *size <= CRED_MAX_CREDENTIAL_BLOB_SIZE)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "the secret is longer than Windows keeps",
            )
        })?;
    // Its whole size at once: a vector that grows leaves copies behind.
    let mut blob = Vec::with_capacity(size as usize);
    blob.extend(secret.encode_utf16().flat_map(u16::to_le_bytes));
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: name.as_mut_ptr(),
        UserName: user.as_mut_ptr(),
        CredentialBlobSize: size,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    // SAFETY: `name` and `user` end in a NUL, `blob` holds `size` bytes, and all three outlive the
    // call, which only reads them.
    let kept = if unsafe { CredWriteW(&credential, 0) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    };
    clear(&mut blob);
    kept
}

/// Removes what is kept under `name`. Nothing kept there is not an error.
///
/// # Errors
/// When Windows refuses.
pub fn delete_credential(name: &str) -> io::Result<()> {
    let name = wide(name)?;
    // SAFETY: `name` ends in a NUL and outlives the call.
    if unsafe { CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) } != 0 {
        return Ok(());
    }
    match io::Error::last_os_error() {
        error if is_not_found(&error) => Ok(()),
        error => Err(error),
    }
}

/// Whether Windows said that no credential has the name.
fn is_not_found(error: &io::Error) -> bool {
    error.raw_os_error() == Some(ERROR_NOT_FOUND.cast_signed())
}

/// `text` as Windows takes it. One with a NUL in it is refused: Windows would
/// read a shorter name, and so another credential.
fn wide(text: &str) -> io::Result<Vec<u16>> {
    if text.contains('\0') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "a credential's name holds no NUL",
        ));
    }
    Ok(text.encode_utf16().chain(Some(0)).collect())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    /// A name of this test's own, removed again even when the test fails.
    struct Name(String);

    impl Name {
        fn new(test: &str) -> Self {
            Self(format!("loam-mail-test/{}-{test}", std::process::id()))
        }
    }

    impl Drop for Name {
        fn drop(&mut self) {
            let _ = delete_credential(&self.0);
        }
    }

    #[test]
    fn a_secret_is_kept_replaced_and_removed() {
        let name = Name::new("kept");
        assert_eq!(read_credential(&name.0).unwrap(), None);
        write_credential(&name.0, "person@example.com", "abcd-efgh").unwrap();
        assert_eq!(
            read_credential(&name.0).unwrap().as_deref(),
            Some("abcd-efgh")
        );
        write_credential(&name.0, "person@example.com", "pässwörd 🔑").unwrap();
        assert_eq!(
            read_credential(&name.0).unwrap().as_deref(),
            Some("pässwörd 🔑")
        );
        delete_credential(&name.0).unwrap();
        assert_eq!(read_credential(&name.0).unwrap(), None);
        delete_credential(&name.0).unwrap();
    }

    #[test]
    fn a_secret_too_long_is_refused_and_the_one_kept_stays() {
        let name = Name::new("long");
        let longest = "x".repeat(CRED_MAX_CREDENTIAL_BLOB_SIZE as usize / 2);
        write_credential(&name.0, "person@example.com", &longest).unwrap();
        let refused = write_credential(&name.0, "person@example.com", &format!("{longest}x"));
        assert_eq!(refused.unwrap_err().kind(), io::ErrorKind::InvalidInput);
        assert_eq!(
            read_credential(&name.0).unwrap().as_deref(),
            Some(&*longest)
        );
    }

    #[test]
    fn a_name_with_a_nul_is_refused() {
        let name = "loam-mail-test/a\0b";
        assert!(read_credential(name).is_err());
        assert!(write_credential(name, "person", "secret").is_err());
        assert!(delete_credential(name).is_err());
    }
}
