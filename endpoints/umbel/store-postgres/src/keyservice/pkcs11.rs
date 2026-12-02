//! PKCS#11 [`KeyService`] implementation over `cryptoki` 0.12.1 (phase 6 specification, section
//! 4.7; D147, D149).
//!
//! - `create`: `C_GenerateKey` (`CKM_AES_KEY_GEN`, 256-bit AES) with `CKA_TOKEN = true`,
//!   `CKA_PRIVATE = true`, `CKA_SENSITIVE = true`, `CKA_EXTRACTABLE = false`, verified
//!   immediately against `CKA_NEVER_EXTRACTABLE = true`.
//! - `wrap` / `unwrap`: `CKM_AES_GCM` with a 12-byte OS-random IV, AAD, and a 128-bit tag,
//!   re-verifying `CKA_NEVER_EXTRACTABLE` on every call so any key that was ever extractable is
//!   refused.
//! - `destroy`: `C_DestroyObject`.

use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use cryptoki::context::{CInitializeArgs, CInitializeFlags, Pkcs11};
use cryptoki::error::{Error as CryptokiError, RvError};
use cryptoki::mechanism::Mechanism;
use cryptoki::mechanism::aead::GcmParams;
use cryptoki::object::{Attribute, AttributeType, KeyType, ObjectClass, ObjectHandle};
use cryptoki::session::{Session, UserType};
use cryptoki::types::{AuthPin, Ulong};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::keyservice::{
    Destroyed, KeyHandle, KeyService, KeyServiceDescriptor, KeyServiceError, KeyServiceKind,
    KeyState, WRAP_VERSION, now_ms,
};
use crate::seal::{KEY_BYTES, fill_random};

/// AES-GCM IV length in bytes (96 bits, NIST SP 800-38D standard).
const GCM_IV_BYTES: usize = 12;
/// AES-GCM authentication tag length in bits (128 bits = 16 bytes).
const GCM_TAG_BITS: Ulong = Ulong::new(128);
const _: () = assert!(KEY_BYTES == 32);
/// AES-256 key length in bytes as a PKCS#11 `CK_ULONG` (`u32` on Windows, `u64` on 64-bit Unix).
const KEY_LEN_ULONG: Ulong = Ulong::new(32);
const GCM_TAG_BYTES: usize = 16;
/// Exact wrapped secret size: `[version: 1][iv: 12][ciphertext: 32][tag: 16]`.
const WRAPPED_LEN: usize = 1 + GCM_IV_BYTES + KEY_BYTES + GCM_TAG_BYTES;
/// Maximum PKCS#11 token label length (`CK_TOKEN_INFO.label`).
const MAX_TOKEN_LABEL: usize = 32;
/// Maximum configured `deletion_delay_days` (section 2.1).
const MAX_DELETION_DELAY_DAYS: u64 = 365;

/// Configuration for opening a [`Pkcs11KeyService`].
#[derive(Clone)]
pub struct Pkcs11Config {
    /// Path to the PKCS#11 shared library (`.so` / `.dylib`).
    pub module_path: PathBuf,
    /// PKCS#11 token label (1 to 32 visible ASCII characters).
    pub token_label: String,
    /// User PIN for PKCS#11 session login (zeroized on drop, never formatted).
    pub pin: Zeroizing<String>,
    /// Deployer-configured deletion delay in days (0..=365).
    pub deletion_delay_days: u64,
}

impl fmt::Debug for Pkcs11Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pkcs11Config")
            .field("module_path", &self.module_path)
            .field("token_label", &self.token_label)
            .field("deletion_delay_days", &self.deletion_delay_days)
            .finish_non_exhaustive()
    }
}

impl Pkcs11Config {
    /// Build a [`Pkcs11Config`] reading the user PIN from `pin_file` (trimming trailing line
    /// endings without logging or retaining unzeroized copies).
    ///
    /// # Errors
    /// [`KeyServiceError::Invalid`] if `pin_file` cannot be read or is empty.
    pub fn from_pin_file(
        module_path: impl Into<PathBuf>,
        token_label: impl Into<String>,
        pin_file: &Path,
        deletion_delay_days: u64,
    ) -> Result<Self, KeyServiceError> {
        let raw = Zeroizing::new(fs::read_to_string(pin_file).map_err(|err| {
            KeyServiceError::Invalid(format!(
                "cannot read pkcs11 pin file {}: {err}",
                pin_file.display()
            ))
        })?);
        let trimmed = raw.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            return Err(KeyServiceError::Invalid(
                "pkcs11 pin file is empty".to_owned(),
            ));
        }
        Ok(Self {
            module_path: module_path.into(),
            token_label: token_label.into(),
            pin: Zeroizing::new(trimmed.to_owned()),
            deletion_delay_days,
        })
    }

    fn validate(&self) -> Result<(), KeyServiceError> {
        if !self.module_path.is_file() {
            return Err(KeyServiceError::Unavailable(format!(
                "pkcs11 module not found at {}",
                self.module_path.display()
            )));
        }
        if self.token_label.is_empty()
            || self.token_label.len() > MAX_TOKEN_LABEL
            || !self.token_label.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(KeyServiceError::Invalid(format!(
                "token_label must be 1 to {MAX_TOKEN_LABEL} visible ASCII characters"
            )));
        }
        if self.pin.is_empty() {
            return Err(KeyServiceError::Invalid(
                "pkcs11 user PIN must not be empty".to_owned(),
            ));
        }
        if self.deletion_delay_days > MAX_DELETION_DELAY_DAYS {
            return Err(KeyServiceError::Invalid(format!(
                "deletion_delay_days {} exceeds {MAX_DELETION_DELAY_DAYS}",
                self.deletion_delay_days
            )));
        }
        Ok(())
    }
}

/// Process-wide handle keeping one initialized [`Pkcs11`] context per shared library path.
///
/// Loaded PKCS#11 modules are pinned for the lifetime of the process rather than `dlclose`d on
/// drop: libraries backed by OpenSSL 3 or Botan (including SoftHSM2) register per-thread
/// `pthread` TSD destructors on calling threads, so unloading the shared object before those
/// threads exit triggers a `SIGSEGV` inside `_pthread_tsd_cleanup`. Individual [`Session`] handles
/// still close cleanly via `C_CloseSession` when each [`Pkcs11KeyService`] drops, and
/// [`finalize_pkcs11_modules`] invokes `C_Finalize` once all worker threads and sessions are gone
/// right before `std::process::exit` so SoftHSM2 tears down while OpenSSL 3 is still alive.
struct Pkcs11ModuleGuard {
    context: Pkcs11,
    finalized: AtomicBool,
}

fn module_registry() -> &'static Mutex<HashMap<PathBuf, Arc<Pkcs11ModuleGuard>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<PathBuf, Arc<Pkcs11ModuleGuard>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn load_module(path: &Path) -> Result<Arc<Pkcs11ModuleGuard>, KeyServiceError> {
    let canonical = fs::canonicalize(path).map_err(|err| {
        KeyServiceError::Unavailable(format!(
            "cannot resolve pkcs11 module {}: {err}",
            path.display()
        ))
    })?;
    let mut reg = module_registry()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(existing) = reg.get(&canonical) {
        if existing.finalized.load(Ordering::Acquire) {
            match existing
                .context
                .initialize(CInitializeArgs::new(CInitializeFlags::OS_LOCKING_OK))
            {
                Ok(()) | Err(CryptokiError::Pkcs11(RvError::CryptokiAlreadyInitialized, _)) => {
                    existing.finalized.store(false, Ordering::Release);
                }
                Err(err) => {
                    return Err(KeyServiceError::Unavailable(format!(
                        "C_Initialize failed for {}: {err}",
                        canonical.display()
                    )));
                }
            }
        }
        return Ok(Arc::clone(existing));
    }
    let ctx = Pkcs11::new(&canonical).map_err(|err| {
        KeyServiceError::Unavailable(format!(
            "cannot load pkcs11 module {}: {err}",
            canonical.display()
        ))
    })?;
    match ctx.initialize(CInitializeArgs::new(CInitializeFlags::OS_LOCKING_OK)) {
        Ok(()) | Err(CryptokiError::Pkcs11(RvError::CryptokiAlreadyInitialized, _)) => {}
        Err(err) => {
            return Err(KeyServiceError::Unavailable(format!(
                "C_Initialize failed for {}: {err}",
                canonical.display()
            )));
        }
    }
    let guard = Arc::new(Pkcs11ModuleGuard {
        context: ctx,
        finalized: AtomicBool::new(false),
    });
    reg.insert(canonical, Arc::clone(&guard));
    Ok(guard)
}

/// Explicitly invoke `C_Finalize` on every loaded PKCS#11 module that has no live
/// [`Pkcs11KeyService`] sessions, while keeping each shared library pinned in memory.
///
/// Called in `umbel`'s `main` after worker threads and [`crate::PgRuntime`] runtimes have exited
/// and right before `std::process::exit`: SoftHSMv2's C++ static destructors run inside glibc
/// `__cxa_finalize` on process exit and can double-free or corrupt the heap against OpenSSL 3's
/// `OPENSSL_cleanup()` if `C_Finalize` was never called (#3767, #3846). Holding the registry's
/// `Pkcs11` prevents `dlclose`, preserving the `_pthread_tsd_cleanup` invariant.
pub fn finalize_pkcs11_modules() {
    let reg = module_registry()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for guard in reg.values() {
        if Arc::strong_count(guard) == 1 && !guard.finalized.swap(true, Ordering::AcqRel) {
            let _ = guard.context.clone().finalize();
        }
    }
}

/// PKCS#11 [`KeyService`] backed by a loaded module and authenticated read-write session.
pub struct Pkcs11KeyService {
    // Drop order invariant: `session` is declared before `_module` so `C_CloseSession` always
    // runs while the module handle is held.
    session: Mutex<Session>,
    pending_cleanup: Mutex<Vec<KeyHandle>>,
    _module: Arc<Pkcs11ModuleGuard>,
    slot: cryptoki::slot::Slot,
    pin: Zeroizing<String>,
    descriptor: KeyServiceDescriptor,
}

impl fmt::Debug for Pkcs11KeyService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pkcs11KeyService")
            .field("descriptor", &self.descriptor)
            .finish_non_exhaustive()
    }
}

impl Pkcs11KeyService {
    /// Open a PKCS#11 token matching `config.token_label`, log in as `CKU_USER`, and verify the
    /// token supports `CKM_AES_KEY_GEN` and `CKM_AES_GCM`.
    ///
    /// # Errors
    /// [`KeyServiceError::Invalid`] on invalid configuration; [`KeyServiceError::Unavailable`] if
    /// the module, token or login fails.
    pub fn open(config: Pkcs11Config) -> Result<Self, KeyServiceError> {
        config.validate()?;
        let module = load_module(&config.module_path)?;
        let ctx = &module.context;

        let slots = ctx
            .get_slots_with_initialized_token()
            .map_err(|err| KeyServiceError::Unavailable(format!("C_GetSlotList failed: {err}")))?;

        let mut matched = None;
        for slot in slots {
            let info = match ctx.get_token_info(slot) {
                Ok(i) => i,
                Err(_) => continue,
            };
            if info.label().trim_end() == config.token_label {
                matched = Some((slot, info));
                break;
            }
        }
        let (slot, token_info) = matched.ok_or_else(|| {
            KeyServiceError::Unavailable(format!(
                "pkcs11 token with label `{}` not found",
                config.token_label
            ))
        })?;

        let lib_info = ctx.get_library_info().ok();
        let product = token_info.model().trim().to_owned();
        let manufacturer = token_info.manufacturer_id().trim().to_owned();
        let lib_desc = lib_info
            .as_ref()
            .map(|i| {
                format!(
                    "{} {}",
                    i.manufacturer_id().trim(),
                    i.library_description().trim()
                )
            })
            .unwrap_or_default();
        let is_software_token = [product.as_str(), manufacturer.as_str(), lib_desc.as_str()]
            .iter()
            .any(|s| s.to_ascii_lowercase().contains("softhsm"));

        let mechanisms = ctx.get_mechanism_list(slot).map_err(|err| {
            KeyServiceError::Unavailable(format!("C_GetMechanismList failed: {err}"))
        })?;
        for required in [
            cryptoki::mechanism::MechanismType::AES_KEY_GEN,
            cryptoki::mechanism::MechanismType::AES_GCM,
        ] {
            if !mechanisms.contains(&required) {
                return Err(KeyServiceError::Unavailable(format!(
                    "pkcs11 token `{}` does not advertise required mechanism {required:?}",
                    config.token_label
                )));
            }
        }

        let session = ctx
            .open_rw_session(slot)
            .map_err(|err| KeyServiceError::Unavailable(format!("C_OpenSession failed: {err}")))?;
        let auth_pin = AuthPin::new((*config.pin).clone().into_boxed_str());
        match session.login(UserType::User, Some(&auth_pin)) {
            Ok(()) | Err(CryptokiError::Pkcs11(RvError::UserAlreadyLoggedIn, _)) => {}
            Err(err) => {
                return Err(KeyServiceError::Unavailable(format!(
                    "pkcs11 C_Login failed: {err}"
                )));
            }
        }

        let descriptor = KeyServiceDescriptor {
            kind: KeyServiceKind::Pkcs11,
            product,
            manufacturer,
            deletion_delay_days: config.deletion_delay_days,
            is_software_token,
        };

        Ok(Self {
            session: Mutex::new(session),
            pending_cleanup: Mutex::new(Vec::new()),
            _module: module,
            slot,
            pin: config.pin,
            descriptor,
        })
    }

    fn reconnect_session(&self, guard: &mut Session) -> Result<(), KeyServiceError> {
        let ctx = &self._module.context;
        let fresh = ctx
            .open_rw_session(self.slot)
            .map_err(|err| KeyServiceError::Unavailable(format!("C_OpenSession failed: {err}")))?;
        let auth_pin = AuthPin::new((*self.pin).clone().into_boxed_str());
        match fresh.login(UserType::User, Some(&auth_pin)) {
            Ok(()) | Err(CryptokiError::Pkcs11(RvError::UserAlreadyLoggedIn, _)) => {}
            Err(err) => {
                return Err(KeyServiceError::Unavailable(format!(
                    "pkcs11 C_Login failed: {err}"
                )));
            }
        }
        *guard = fresh;
        Ok(())
    }

    /// Test-only helper creating an **extractable** AES-256 token key so tests can verify that
    /// [`Pkcs11KeyService`] refuses any key whose `CKA_NEVER_EXTRACTABLE` attribute is false.
    ///
    /// # Errors
    /// [`KeyServiceError`] if key creation fails.
    #[cfg(feature = "testkit")]
    pub fn create_extractable_key_for_test(
        &self,
        label: &str,
    ) -> Result<KeyHandle, KeyServiceError> {
        let handle = KeyHandle::parse(label)?;
        let session = self
            .session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let id_bytes = key_id_bytes(handle.as_str());
        let template = [
            Attribute::Class(ObjectClass::SECRET_KEY),
            Attribute::KeyType(KeyType::AES),
            Attribute::ValueLen(KEY_LEN_ULONG),
            Attribute::Token(true),
            Attribute::Private(true),
            Attribute::Sensitive(false),
            Attribute::Extractable(true),
            Attribute::Encrypt(true),
            Attribute::Decrypt(true),
            Attribute::Label(handle.as_str().as_bytes().to_vec()),
            Attribute::Id(id_bytes),
        ];
        session
            .generate_key(&Mechanism::AesKeyGen, &template)
            .map_err(|err| {
                KeyServiceError::Unavailable(format!(
                    "C_GenerateKey (test extractable) failed: {err}"
                ))
            })?;
        Ok(handle)
    }

    fn record_pending_cleanup(&self, handle: KeyHandle) {
        let mut q = self
            .pending_cleanup
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !q.contains(&handle) {
            q.push(handle);
        }
    }

    /// Best-effort retry of any previously rejected token object whose `C_DestroyObject` did not
    /// confirm deletion due to a transient session/token error.
    fn drain_pending_cleanup(&self, session: &Session) {
        let handles: Vec<KeyHandle> = {
            let mut q = self
                .pending_cleanup
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if q.is_empty() {
                return;
            }
            std::mem::take(&mut *q)
        };
        let mut remaining = Vec::new();
        for handle in handles {
            match Self::find_single(session, &handle) {
                Ok(None) => {}
                Ok(Some(obj)) => {
                    if session.destroy_object(obj).is_err() {
                        remaining.push(handle);
                    }
                }
                Err(_) => remaining.push(handle),
            }
        }
        if !remaining.is_empty() {
            let mut q = self
                .pending_cleanup
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            for h in remaining {
                if !q.contains(&h) {
                    q.push(h);
                }
            }
        }
    }

    fn run_with_reconnect<T>(
        &self,
        mut op: impl FnMut(&Session) -> Result<T, Pkcs11OpErr>,
    ) -> Result<T, KeyServiceError> {
        let mut session = self
            .session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.drain_pending_cleanup(&session);
        match op(&session) {
            Ok(v) => Ok(v),
            Err(Pkcs11OpErr::Cryptoki { err, .. }) if is_session_error(&err) => {
                self.reconnect_session(&mut session)?;
                self.drain_pending_cleanup(&session);
                match op(&session) {
                    Ok(v) => Ok(v),
                    Err(err2) => Err(err2.into_key_service_error()),
                }
            }
            Err(err) => Err(err.into_key_service_error()),
        }
    }

    fn find_single(
        session: &Session,
        key: &KeyHandle,
    ) -> Result<Option<ObjectHandle>, Pkcs11OpErr> {
        let template = [
            Attribute::Class(ObjectClass::SECRET_KEY),
            Attribute::KeyType(KeyType::AES),
            Attribute::Label(key.as_str().as_bytes().to_vec()),
            Attribute::Id(key_id_bytes(key.as_str())),
        ];
        let handles = session
            .find_objects(&template)
            .map_err(|err| Pkcs11OpErr::unavailable("C_FindObjects", err))?;
        match handles.len() {
            0 => Ok(None),
            1 => Ok(Some(handles[0])),
            n => Err(Pkcs11OpErr::Direct(KeyServiceError::Invalid(format!(
                "ambiguous pkcs11 key label `{key}` ({n} objects found)"
            )))),
        }
    }

    /// Enforce section 4.7: refuse any key whose PKCS#11 attributes show it is extractable,
    /// was ever extractable (`CKA_NEVER_EXTRACTABLE` false), or is not sensitive.
    fn verify_non_extractable(
        session: &Session,
        key: &KeyHandle,
        obj: ObjectHandle,
    ) -> Result<(), Pkcs11OpErr> {
        let attrs = session
            .get_attributes(
                obj,
                &[
                    AttributeType::NeverExtractable,
                    AttributeType::Extractable,
                    AttributeType::Sensitive,
                    AttributeType::AlwaysSensitive,
                ],
            )
            .map_err(|err| Pkcs11OpErr::unavailable("C_GetAttributeValue", err))?;

        let mut never_extractable = None;
        let mut extractable = None;
        let mut sensitive = None;
        let mut always_sensitive = None;

        for attr in attrs {
            match attr {
                Attribute::NeverExtractable(v) => never_extractable = Some(v),
                Attribute::Extractable(v) => extractable = Some(v),
                Attribute::Sensitive(v) => sensitive = Some(v),
                Attribute::AlwaysSensitive(v) => always_sensitive = Some(v),
                _ => {}
            }
        }

        if never_extractable != Some(true)
            || extractable != Some(false)
            || sensitive != Some(true)
            || always_sensitive != Some(true)
        {
            return Err(Pkcs11OpErr::Direct(KeyServiceError::ExtractableKey(
                format!(
                    "pkcs11 key `{key}` failed non-extractable policy \
                 (never_extractable={never_extractable:?}, extractable={extractable:?}, \
                 sensitive={sensitive:?}, always_sensitive={always_sensitive:?})"
                ),
            )));
        }
        Ok(())
    }
}

enum Pkcs11OpErr {
    Direct(KeyServiceError),
    Cryptoki {
        op: &'static str,
        err: CryptokiError,
        crypto: bool,
    },
}

impl Pkcs11OpErr {
    fn unavailable(op: &'static str, err: CryptokiError) -> Self {
        Self::Cryptoki {
            op,
            err,
            crypto: false,
        }
    }

    fn crypto(op: &'static str, err: CryptokiError) -> Self {
        Self::Cryptoki {
            op,
            err,
            crypto: true,
        }
    }

    fn into_key_service_error(self) -> KeyServiceError {
        match self {
            Self::Direct(err) => err,
            Self::Cryptoki { op, err, crypto } => {
                if crypto {
                    classify_crypto_error(op, err)
                } else {
                    KeyServiceError::Unavailable(format!("{op} failed: {err}"))
                }
            }
        }
    }
}

impl Pkcs11KeyService {
    fn generate_aes_token_key(
        session: &Session,
        handle: &KeyHandle,
    ) -> Result<ObjectHandle, Pkcs11OpErr> {
        let id_bytes = key_id_bytes(handle.as_str());
        let template = [
            Attribute::Class(ObjectClass::SECRET_KEY),
            Attribute::KeyType(KeyType::AES),
            Attribute::ValueLen(KEY_LEN_ULONG),
            Attribute::Token(true),
            Attribute::Private(true),
            Attribute::Sensitive(true),
            Attribute::Extractable(false),
            Attribute::Encrypt(true),
            Attribute::Decrypt(true),
            Attribute::Label(handle.as_str().as_bytes().to_vec()),
            Attribute::Id(id_bytes),
        ];
        session
            .generate_key(&Mechanism::AesKeyGen, &template)
            .map_err(|err| Pkcs11OpErr::unavailable("C_GenerateKey", err))
    }
}

impl KeyService for Pkcs11KeyService {
    fn descriptor(&self) -> KeyServiceDescriptor {
        self.descriptor.clone()
    }

    fn create(&self, label: &str) -> Result<KeyHandle, KeyServiceError> {
        enum CreatePhase {
            Initial,
            Generated,
            CleanupAfterPolicyError,
        }

        let handle = KeyHandle::parse(label)?;
        // Hold `self.session` across both attempts AND any `record_pending_cleanup` write so no
        // concurrent `create` can drain a queued cleanup and reuse `handle` before this call
        // finishes recording pending cleanup.
        let mut session = self
            .session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.drain_pending_cleanup(&session);

        let mut phase = CreatePhase::Initial;
        let mut saved_policy_err: Option<KeyServiceError> = None;
        let mut attempt = |sess: &Session| -> Result<KeyHandle, Pkcs11OpErr> {
            if matches!(phase, CreatePhase::CleanupAfterPolicyError) {
                match Self::find_single(sess, &handle) {
                    Ok(None) => {}
                    Ok(Some(existing)) => {
                        if sess.destroy_object(existing).is_err() {
                            self.record_pending_cleanup(handle.clone());
                        }
                    }
                    Err(_) => {
                        self.record_pending_cleanup(handle.clone());
                    }
                }
                let err = saved_policy_err.clone().unwrap_or_else(|| {
                    KeyServiceError::Unavailable("pkcs11 create cleanup".to_owned())
                });
                return Err(Pkcs11OpErr::Direct(err));
            }
            let obj = match phase {
                CreatePhase::Generated => match Self::find_single(sess, &handle)? {
                    Some(existing) => existing,
                    None => Self::generate_aes_token_key(sess, &handle)?,
                },
                CreatePhase::Initial => {
                    if Self::find_single(sess, &handle)?.is_some() {
                        return Err(Pkcs11OpErr::Direct(KeyServiceError::Invalid(format!(
                            "pkcs11 key `{handle}` already exists"
                        ))));
                    }
                    phase = CreatePhase::Generated;
                    Self::generate_aes_token_key(sess, &handle)?
                }
                CreatePhase::CleanupAfterPolicyError => unreachable!("handled above"),
            };
            match Self::verify_non_extractable(sess, &handle, obj) {
                Ok(()) => Ok(handle.clone()),
                Err(Pkcs11OpErr::Cryptoki { op, err, .. }) if is_session_error(&err) => {
                    // Do not call `destroy_object` on the broken session; propagate the session
                    // error so reconnect finishes verification/cleanup on a fresh session.
                    Err(Pkcs11OpErr::unavailable(op, err))
                }
                Err(err) => {
                    let policy_err = err.into_key_service_error();
                    if let Err(destroy_err) = sess.destroy_object(obj) {
                        if is_session_error(&destroy_err) {
                            saved_policy_err = Some(policy_err);
                            phase = CreatePhase::CleanupAfterPolicyError;
                            return Err(Pkcs11OpErr::unavailable("C_DestroyObject", destroy_err));
                        }
                        self.record_pending_cleanup(handle.clone());
                    }
                    Err(Pkcs11OpErr::Direct(policy_err))
                }
            }
        };

        match attempt(&session) {
            Ok(v) => Ok(v),
            Err(Pkcs11OpErr::Cryptoki { err, .. }) if is_session_error(&err) => {
                if let Err(reconn_err) = self.reconnect_session(&mut session) {
                    if let Some(policy_err) = saved_policy_err {
                        // Recorded strictly once, while still holding `self.session`.
                        self.record_pending_cleanup(handle);
                        return Err(policy_err);
                    }
                    return Err(reconn_err);
                }
                self.drain_pending_cleanup(&session);
                match attempt(&session) {
                    Ok(v) => Ok(v),
                    Err(err2) => Err(err2.into_key_service_error()),
                }
            }
            Err(err) => Err(err.into_key_service_error()),
        }
    }

    fn wrap(
        &self,
        key: &KeyHandle,
        secret: &[u8; 32],
        aad: &[u8],
    ) -> Result<Vec<u8>, KeyServiceError> {
        let mut iv_param = [0u8; GCM_IV_BYTES];
        fill_random(&mut iv_param)
            .map_err(|err| KeyServiceError::Unavailable(format!("rng failed: {err}")))?;
        let (effective_iv, ct) = self.run_with_reconnect(|session| {
            let obj = Self::find_single(session, key)?.ok_or_else(|| {
                Pkcs11OpErr::Direct(KeyServiceError::KeyDestroyed(format!(
                    "key `{key}` not found"
                )))
            })?;
            Self::verify_non_extractable(session, key, obj)?;
            let mut iv_buf = iv_param;
            let params = GcmParams::new(&mut iv_buf, aad, GCM_TAG_BITS).map_err(|err| {
                Pkcs11OpErr::Direct(KeyServiceError::Invalid(format!(
                    "invalid AES-GCM parameters: {err}"
                )))
            })?;
            let ct = session
                .encrypt(&Mechanism::AesGcm(params), obj, secret)
                .map_err(|err| Pkcs11OpErr::crypto("C_Encrypt (AES-GCM)", err))?;
            Ok((iv_buf, ct))
        })?;
        if ct.len() != KEY_BYTES + GCM_TAG_BYTES {
            return Err(KeyServiceError::CryptoFailed(format!(
                "unexpected AES-GCM ciphertext length {} (expected {})",
                ct.len(),
                KEY_BYTES + GCM_TAG_BYTES
            )));
        }
        let mut out = Vec::with_capacity(WRAPPED_LEN);
        out.push(WRAP_VERSION);
        // Serialize `effective_iv` (not the pre-call buffer) so modules that overwrite `pIv` with
        // a hardware-generated IV still produce an unwrappable envelope.
        out.extend_from_slice(&effective_iv);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    fn unwrap(
        &self,
        key: &KeyHandle,
        wrapped: &[u8],
        aad: &[u8],
    ) -> Result<Zeroizing<[u8; 32]>, KeyServiceError> {
        if wrapped.len() != WRAPPED_LEN || wrapped[0] != WRAP_VERSION {
            return Err(KeyServiceError::CryptoFailed(format!(
                "invalid wrapped key envelope (len {})",
                wrapped.len()
            )));
        }
        let ct = &wrapped[1 + GCM_IV_BYTES..];
        let plain = Zeroizing::new(self.run_with_reconnect(|session| {
            let obj = Self::find_single(session, key)?.ok_or_else(|| {
                Pkcs11OpErr::Direct(KeyServiceError::KeyDestroyed(format!(
                    "key `{key}` not found"
                )))
            })?;
            Self::verify_non_extractable(session, key, obj)?;
            let mut iv = [0u8; GCM_IV_BYTES];
            iv.copy_from_slice(&wrapped[1..1 + GCM_IV_BYTES]);
            let params = GcmParams::new(&mut iv, aad, GCM_TAG_BITS).map_err(|err| {
                Pkcs11OpErr::Direct(KeyServiceError::Invalid(format!(
                    "invalid AES-GCM parameters: {err}"
                )))
            })?;
            match session.decrypt(&Mechanism::AesGcm(params), obj, ct) {
                Ok(bytes) => Ok(bytes),
                Err(
                    err @ CryptokiError::Pkcs11(RvError::GeneralError | RvError::FunctionFailed, _),
                ) => {
                    // Older PKCS#11 modules — notably SoftHSMv2 2.6.x (before SoftHSMv2#690 in
                    // 2.7.0, shipped by Ubuntu) — return `CKR_GENERAL_ERROR` instead of
                    // `CKR_ENCRYPTED_DATA_INVALID` when AES-GCM tag/AAD verification fails in
                    // `SymDecrypt`. Probe the session and key object so a healthy token + live key
                    // maps unambiguously to `CryptoFailed`, while a dropped session or destroyed
                    // key still maps to reconnect / `Unavailable` / `KeyDestroyed`.
                    match Self::find_single(session, key)? {
                        Some(_) => Err(Pkcs11OpErr::Direct(KeyServiceError::CryptoFailed(
                            format!("C_Decrypt (AES-GCM) failed: {err}"),
                        ))),
                        None => Err(Pkcs11OpErr::Direct(KeyServiceError::KeyDestroyed(format!(
                            "key `{key}` not found"
                        )))),
                    }
                }
                Err(err) => Err(Pkcs11OpErr::crypto("C_Decrypt (AES-GCM)", err)),
            }
        })?);
        if plain.len() != KEY_BYTES {
            return Err(KeyServiceError::CryptoFailed(format!(
                "unexpected unwrapped secret length {} (expected {KEY_BYTES})",
                plain.len()
            )));
        }
        let mut out = Zeroizing::new([0u8; KEY_BYTES]);
        out.copy_from_slice(&plain);
        Ok(out)
    }

    fn destroy(&self, key: &KeyHandle) -> Result<Destroyed, KeyServiceError> {
        self.run_with_reconnect(|session| {
            if let Some(obj) = Self::find_single(session, key)? {
                session
                    .destroy_object(obj)
                    .map_err(|err| Pkcs11OpErr::unavailable("C_DestroyObject", err))?;
            }
            Ok(Destroyed {
                state: KeyState::Destroyed,
                destroyed_at_ms: now_ms(),
            })
        })
    }

    fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError> {
        self.run_with_reconnect(|session| match Self::find_single(session, key)? {
            None => Ok(KeyState::Destroyed),
            Some(obj) => {
                Self::verify_non_extractable(session, key, obj)?;
                Ok(KeyState::Active)
            }
        })
    }
}

fn is_session_error(err: &CryptokiError) -> bool {
    matches!(
        err,
        CryptokiError::Pkcs11(
            RvError::SessionHandleInvalid
                | RvError::SessionClosed
                | RvError::UserNotLoggedIn
                | RvError::SessionReadOnly,
            _
        )
    )
}

fn classify_crypto_error(op: &str, err: CryptokiError) -> KeyServiceError {
    match err {
        CryptokiError::Pkcs11(
            RvError::EncryptedDataInvalid
            | RvError::EncryptedDataLenRange
            | RvError::DataInvalid
            | RvError::DataLenRange
            | RvError::SignatureInvalid
            | RvError::SignatureLenRange,
            _,
        ) => KeyServiceError::CryptoFailed(format!("{op} failed: {err}")),
        other => KeyServiceError::Unavailable(format!("{op} failed: {other}")),
    }
}

fn key_id_bytes(label: &str) -> Vec<u8> {
    Sha256::digest(label.as_bytes()).to_vec()
}
