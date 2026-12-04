//! Optional embedding providers for Umbel record lanes (records host specification, section 9;
//! D166, D168).
//!
//! Three providers sit behind Cargo features, none enabled by default:
//!
//! - `static`: local token-lookup embeddings via `model2vec-rs`, loaded from pinned workspace
//!   bytes with network downloads compiled out.
//! - `onnx`: local transformer embeddings via `fastembed`, loaded from pinned workspace bytes
//!   with `hf-hub` compiled out.
//! - `http`: an OpenAI-compatible embeddings endpoint over `https`, or `http` to a literal
//!   loopback address, never following redirects and capping responses at 16 MiB.
//!
//! No error message returned by any provider holds a record's or query's text.

#[cfg(feature = "http")]
mod http;
#[cfg(feature = "onnx")]
mod onnx;
#[cfg(feature = "static")]
mod static_model;

#[cfg(feature = "http")]
pub use http::{HttpConfig, HttpEmbedder, check_http_url};
#[cfg(feature = "onnx")]
pub use onnx::{OnnxEmbedder, OnnxFiles, OnnxPooling};
#[cfg(feature = "static")]
pub use static_model::StaticEmbedder;

use umbel_store::EmbedError;

/// The fewest dimensions a model may produce (section 9.2).
pub const MIN_DIMENSIONS: usize = 16;
/// The most dimensions a model may produce (section 9.2).
pub const MAX_DIMENSIONS: usize = 4096;
/// The most texts one HTTP embedding request sends (section 9.2).
pub const MAX_HTTP_BATCH: usize = 64;
/// The largest HTTP embedding response body accepted, in bytes (16 MiB, section 9.2).
pub const MAX_HTTP_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// Verify that `dimensions` is within `[MIN_DIMENSIONS, MAX_DIMENSIONS]`.
///
/// # Errors
/// [`EmbedError::Invalid`] when out of range.
pub fn check_dimensions(dimensions: usize) -> Result<usize, EmbedError> {
    if (MIN_DIMENSIONS..=MAX_DIMENSIONS).contains(&dimensions) {
        Ok(dimensions)
    } else {
        Err(EmbedError::Invalid(format!(
            "model dimensions must be {MIN_DIMENSIONS} to {MAX_DIMENSIONS}, got {dimensions}"
        )))
    }
}

/// Verify that a provider produced `expected` vectors, each of `dimensions` finite numbers.
///
/// # Errors
/// [`EmbedError::Invalid`] naming the count or dimension mismatch, never any text.
#[cfg(any(feature = "static", feature = "onnx", feature = "http", test))]
pub(crate) fn check_vectors(
    vectors: Vec<Vec<f32>>,
    expected: usize,
    dimensions: usize,
) -> Result<Vec<Vec<f32>>, EmbedError> {
    if vectors.len() != expected {
        return Err(EmbedError::Invalid(format!(
            "expected {expected} vectors, got {}",
            vectors.len()
        )));
    }
    for (index, vector) in vectors.iter().enumerate() {
        if vector.len() != dimensions {
            return Err(EmbedError::Invalid(format!(
                "vector {index} has {} numbers, expected {dimensions}",
                vector.len()
            )));
        }
        if !vector.iter().all(|v| v.is_finite()) {
            return Err(EmbedError::Invalid(format!(
                "vector {index} holds a non-finite number"
            )));
        }
    }
    Ok(vectors)
}

/// Whether this CPU can run the prebuilt ONNX Runtime that the `onnx` provider links.
///
/// On x86-64 that runtime is built for AVX2 and stops the process with an illegal instruction
/// without it, which would end the host rather than leave the model unloaded (section 9.2).
/// Other architectures report `true`.
#[cfg(any(feature = "onnx", test))]
pub(crate) fn host_has_avx2() -> bool {
    #[cfg(target_arch = "x86_64")]
    {
        std::arch::is_x86_feature_detected!("avx2")
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        true
    }
}

/// Refuse to start ONNX Runtime on a CPU without the AVX2 its prebuilt binaries need. Takes the
/// detected feature as a value so the refusal can be tested on any CPU.
///
/// # Errors
/// [`EmbedError::Invalid`] naming AVX2 when `avx2` is `false`.
#[cfg(any(feature = "onnx", test))]
pub(crate) fn check_onnx_cpu(avx2: bool) -> Result<(), EmbedError> {
    if avx2 {
        Ok(())
    } else {
        Err(EmbedError::Invalid(
            "the onnx provider needs a CPU with AVX2, and this one has none; its prebuilt ONNX \
             Runtime would stop the host with an illegal instruction, so use the static or http \
             provider on this machine"
                .to_owned(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cpu_without_avx2_is_refused_before_the_onnx_runtime_starts() {
        let err = check_onnx_cpu(false).expect_err("no AVX2 must refuse");
        let EmbedError::Invalid(message) = err else {
            panic!("expected Invalid, got {err:?}");
        };
        assert!(message.contains("AVX2"), "{message}");
        assert!(!message.contains("  "), "{message}");
        assert_eq!(check_onnx_cpu(true), Ok(()));
        let _ = host_has_avx2();
    }

    #[test]
    fn dimensions_are_bounded_to_16_through_4096() {
        assert!(check_dimensions(15).is_err());
        assert_eq!(check_dimensions(16), Ok(16));
        assert_eq!(check_dimensions(4096), Ok(4096));
        assert!(check_dimensions(4097).is_err());
    }

    #[test]
    fn check_vectors_refuses_wrong_count_length_or_non_finite() {
        let good = vec![vec![0.5; 16], vec![0.25; 16]];
        assert!(check_vectors(good, 2, 16).is_ok());
        assert!(check_vectors(vec![vec![0.5; 16]], 2, 16).is_err());
        assert!(check_vectors(vec![vec![0.5; 15]], 1, 16).is_err());
        let mut bad = vec![0.5; 16];
        bad[3] = f32::NAN;
        assert!(check_vectors(vec![bad], 1, 16).is_err());
        let mut inf = vec![0.5; 16];
        inf[0] = f32::INFINITY;
        assert!(check_vectors(vec![inf], 1, 16).is_err());
    }
}
