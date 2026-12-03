//! Atomic extended long-lived key operations and prefix queries for [`super::FilesKeyring`].

use std::io::Write;

use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::keyring::{
    MAX_EXTENDED_LONG_LIVED_BYTES, decode_extended_len_header, encode_extended_len_header,
    is_extended_chunk_name, verify_extended_digest,
};
use crate::seal::{KEY_BYTES, encode_hex, fill_random};

use super::{
    DirHandle, FilesKeyring, load_state, long_lived_filename, open_long_lived_dir, read_key_in_dir,
    save_state, verify_regular_0600,
};

pub(super) fn import_extended(
    kr: &FilesKeyring,
    base: &str,
    bytes: &[u8],
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    if bytes.len() < KEY_BYTES || bytes.len() > MAX_EXTENDED_LONG_LIVED_BYTES {
        return Err(StoreError::invalid(format!(
            "extended long-lived key `{base}` must be between {KEY_BYTES} and {MAX_EXTENDED_LONG_LIVED_BYTES} bytes (got {})",
            bytes.len()
        )));
    }
    let base_file = long_lived_filename(base)?;
    let guard = kr.acquire_lock()?;
    let dir = open_long_lived_dir(guard.root_dir, true)?
        .ok_or_else(|| StoreError::Corrupt("failed to open long_lived directory".to_owned()))?;
    if dir.exists_no_follow(&base_file)? {
        let first = read_key_in_dir(&dir, &base_file)?;
        let existing = assemble_extended_in_dir(&dir, base, &first)?;
        if existing.as_slice() == bytes {
            return Ok(());
        }
        return Err(StoreError::Conflict {
            current: Some(format!(
                "long-lived key `{base}` already exists with different material"
            )),
        });
    }
    // `base_file` is always written last as the commit point; under the exclusive lock, any
    // leftover `:len` or `:p*` files without `base_file` are unpublished debris from a crashed
    // prior attempt and are wiped and removed before writing the fresh bundle.
    cleanup_unpublished_extended_in_dir(&dir, base)?;
    if bytes.len() > KEY_BYTES {
        for (idx, chunk) in bytes[KEY_BYTES..].chunks(KEY_BYTES).enumerate() {
            let mut block = Zeroizing::new([0u8; KEY_BYTES]);
            block[..chunk.len()].copy_from_slice(chunk);
            let pf = long_lived_filename(&format!("{base}:p{}", idx + 1))?;
            let _ = dir.create_once_0600(&pf, &*block)?;
        }
        let len_block = encode_extended_len_header(bytes);
        let lf = long_lived_filename(&format!("{base}:len"))?;
        let _ = dir.create_once_0600(&lf, &len_block)?;
    }
    let _ = dir.create_once_0600(&base_file, &bytes[..KEY_BYTES])?;
    let mut state = load_state(guard.root_dir)?;
    state.generation = state.generation.saturating_add(1);
    save_state(guard.root_dir, &state)
}

pub(super) fn get_or_create_extended(
    kr: &FilesKeyring,
    base: &str,
) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    umbel_store::blocking::check()?;
    let base_file = long_lived_filename(base)?;
    let guard = kr.acquire_lock()?;
    let dir = open_long_lived_dir(guard.root_dir, true)?
        .ok_or_else(|| StoreError::Corrupt("failed to open long_lived directory".to_owned()))?;
    if dir.exists_no_follow(&base_file)? {
        let first = read_key_in_dir(&dir, &base_file)?;
        return assemble_extended_in_dir(&dir, base, &first);
    }
    cleanup_unpublished_extended_in_dir(&dir, base)?;
    let mut fresh = Zeroizing::new([0u8; KEY_BYTES]);
    fill_random(&mut *fresh)?;
    let _ = dir.create_once_0600(&base_file, &*fresh)?;
    Ok(Zeroizing::new(fresh.to_vec()))
}

pub(super) fn load_extended(
    kr: &FilesKeyring,
    base: &str,
) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
    umbel_store::blocking::check()?;
    let base_file = long_lived_filename(base)?;
    let guard = kr.acquire_lock()?;
    let Some(dir) = open_long_lived_dir(guard.root_dir, false)? else {
        return Ok(None);
    };
    if !dir.exists_no_follow(&base_file)? {
        return Ok(None);
    }
    let first = read_key_in_dir(&dir, &base_file)?;
    assemble_extended_in_dir(&dir, base, &first).map(Some)
}

fn assemble_extended_in_dir(
    dir: &DirHandle,
    base: &str,
    first: &[u8; KEY_BYTES],
) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    let lf = long_lived_filename(&format!("{base}:len"))?;
    if !dir.exists_no_follow(&lf)? {
        // Never silently truncate an extended key to 32 bytes if canonical numeric continuation
        // chunks (`{base}:p1`..=`:p2047`, up to `MAX_EXTENDED_CHUNKS`) exist without a `:len` header.
        let part_hex = encode_hex(format!("{base}:p").as_bytes());
        for fname in dir.list_entry_names()? {
            if fname.starts_with(&part_hex)
                && let Some(hex_part) = fname.strip_suffix(".key")
                && let Some(raw) = decode_hex_bytes(hex_part)
                && let Ok(decoded) = String::from_utf8(raw)
                && is_extended_chunk_name(base, &decoded)
            {
                return Err(StoreError::Corrupt(format!(
                    "extended host key `{base}` is missing `{base}:len` while continuation chunk `{decoded}` exists"
                )));
            }
        }
        return Ok(Zeroizing::new(first.to_vec()));
    }
    let len_block = read_key_in_dir(dir, &lf)?;
    let (total_len, tag) = decode_extended_len_header(base, &len_block)?;
    let mut out = Zeroizing::new(Vec::with_capacity(total_len));
    out.extend_from_slice(first);
    for idx in 1..=(total_len - KEY_BYTES).div_ceil(KEY_BYTES) {
        let pf = long_lived_filename(&format!("{base}:p{idx}"))?;
        let chunk = read_key_in_dir(dir, &pf)?;
        let take = (total_len - out.len()).min(KEY_BYTES);
        out.extend_from_slice(&chunk[..take]);
    }
    verify_extended_digest(base, &out, &tag)?;
    Ok(out)
}

fn wipe_and_unlink_if_present(dir: &DirHandle, fname: &str) -> Result<(), StoreError> {
    if !dir.exists_no_follow(fname)? {
        return Ok(());
    }
    if let Ok(mut file) = dir.open_write_no_follow(fname)
        && verify_regular_0600(&file, fname).is_ok()
    {
        let _ = file.write_all(&[0u8; KEY_BYTES]);
        let _ = file.sync_all();
    }
    dir.unlink_file(fname)
}

fn cleanup_unpublished_extended_in_dir(dir: &DirHandle, base: &str) -> Result<(), StoreError> {
    let lf = long_lived_filename(&format!("{base}:len"))?;
    wipe_and_unlink_if_present(dir, &lf)?;
    let part_hex = encode_hex(format!("{base}:p").as_bytes());
    for fname in dir.list_entry_names()? {
        if fname.starts_with(&part_hex)
            && let Some(hex_part) = fname.strip_suffix(".key")
            && let Some(raw) = decode_hex_bytes(hex_part)
            && let Ok(decoded) = String::from_utf8(raw)
            && is_extended_chunk_name(base, &decoded)
        {
            wipe_and_unlink_if_present(dir, &fname)?;
        }
    }
    Ok(())
}

fn decode_hex_bytes(hex: &str) -> Option<Vec<u8>> {
    if !hex.len().is_multiple_of(2) {
        return None;
    }
    let nib = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    };
    let mut out = Vec::with_capacity(hex.len() / 2);
    for pair in hex.as_bytes().as_chunks::<2>().0 {
        out.push((nib(pair[0])? << 4) | nib(pair[1])?);
    }
    Some(out)
}
