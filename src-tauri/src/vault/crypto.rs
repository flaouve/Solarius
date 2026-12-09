use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::error::SolariusError;

/// Default Argon2id memory cost in KiB (64 MiB).
pub const ARGON2_M_COST: u32 = 65_536;
/// Default Argon2id time cost (iterations).
pub const ARGON2_T_COST: u32 = 3;
/// Default Argon2id parallelism.
pub const ARGON2_P_COST: u32 = 4;
/// Argon2id algorithm identifier stored in `VaultHeader`.
pub const ARGON2_ALG: &str = "argon2id";

const FIDO2_HKDF_INFO: &[u8] = b"solarius-fido2-mek-v1";
const RECOVERY_HKDF_INFO: &[u8] = b"solarius-recovery-mek-v1";
const CROCKFORD_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RECOVERY_ENCODED_LEN: usize = 52;

/// Key derivation parameters stored in `VaultHeader::kdf`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KdfParams {
    /// KDF algorithm identifier (`"argon2id"`).
    pub alg: String,
    /// Memory cost in KiB (`65536`).
    pub m_cost: u32,
    /// Number of iterations (`3`).
    pub t_cost: u32,
    /// Degree of parallelism (`4`).
    pub p_cost: u32,
    /// Base64-encoded 16-byte random salt.
    pub salt_b64: String,
}

impl KdfParams {
    /// Creates new default Argon2id KDF parameters with a fresh 16-byte random salt.
    pub fn new_random() -> Self {
        let mut salt = [0u8; 16];
        OsRng.fill_bytes(&mut salt);
        Self {
            alg: ARGON2_ALG.to_string(),
            m_cost: ARGON2_M_COST,
            t_cost: ARGON2_T_COST,
            p_cost: ARGON2_P_COST,
            salt_b64: BASE64.encode(salt),
        }
    }

    /// Decodes `salt_b64` into a 16-byte salt array.
    pub fn salt_bytes(&self) -> Result<[u8; 16], SolariusError> {
        decode_fixed_b64(&self.salt_b64, "kdf.salt_b64")
    }
}

/// Decodes a base64 string into a fixed-size byte array, returning `VaultFormat` on mismatch.
pub(crate) fn decode_fixed_b64<const N: usize>(
    encoded: &str,
    field_name: &str,
) -> Result<[u8; N], SolariusError> {
    let bytes = BASE64
        .decode(encoded)
        .map_err(|e| SolariusError::VaultFormat(format!("invalid base64 in {field_name}: {e}")))?;
    bytes.try_into().map_err(|v: Vec<u8>| {
        SolariusError::VaultFormat(format!(
            "invalid length for {field_name}: expected {N} bytes, got {}",
            v.len()
        ))
    })
}

/// Derives a 32-byte Key Encryption Key (KEK) from a master password using Argon2id.
pub fn derive_argon2id_kek(
    password: &str,
    salt: &[u8; 16],
    params: &KdfParams,
) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
    if params.alg != ARGON2_ALG {
        return Err(SolariusError::Crypto(format!(
            "unsupported KDF algorithm: {}",
            params.alg
        )));
    }
    if !(1024..=1_048_576).contains(&params.m_cost) {
        return Err(SolariusError::VaultFormat(format!(
            "Argon2id m_cost {} out of allowed range (1024..=1048576)",
            params.m_cost
        )));
    }
    if !(1..=64).contains(&params.t_cost) {
        return Err(SolariusError::VaultFormat(format!(
            "Argon2id t_cost {} out of allowed range (1..=64)",
            params.t_cost
        )));
    }
    if !(1..=64).contains(&params.p_cost) {
        return Err(SolariusError::VaultFormat(format!(
            "Argon2id p_cost {} out of allowed range (1..=64)",
            params.p_cost
        )));
    }
    let argon_params = Params::new(params.m_cost, params.t_cost, params.p_cost, Some(32))
        .map_err(|e| SolariusError::Crypto(format!("invalid Argon2id parameters: {e}")))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, argon_params);

    let mut kek = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(password.as_bytes(), salt, &mut *kek)
        .map_err(|e| SolariusError::Crypto(format!("Argon2id key derivation failed: {e}")))?;
    Ok(kek)
}

/// Derives a 32-byte FIDO2-bound KEK using HKDF-SHA256 over `argon2_kek || hmac_secret`.
pub fn derive_fido2_kek(
    argon2_kek: &[u8; 32],
    hmac_secret: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
    let mut ikm = Zeroizing::new([0u8; 64]);
    ikm[..32].copy_from_slice(argon2_kek);
    ikm[32..].copy_from_slice(hmac_secret);

    let hk = Hkdf::<Sha256>::new(None, ikm.as_ref());
    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(FIDO2_HKDF_INFO, &mut *out)
        .map_err(|e| SolariusError::Crypto(format!("HKDF expansion failed: {e}")))?;
    Ok(out)
}

/// Derives a 32-byte recovery KEK using HKDF-SHA256 over `recovery_key` with `salt`.
pub fn derive_recovery_kek(
    recovery_key: &[u8; 32],
    salt: &[u8; 16],
) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), recovery_key);
    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(RECOVERY_HKDF_INFO, &mut *out)
        .map_err(|e| SolariusError::Crypto(format!("recovery HKDF expansion failed: {e}")))?;
    Ok(out)
}

/// Encrypts `plaintext` with AES-256-GCM using `key`, `nonce`, and `aad`.
pub fn seal_with_aad(
    key: &[u8; 32],
    nonce: &[u8; 12],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, SolariusError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| SolariusError::Crypto(format!("cipher init failed: {e}")))?;
    cipher
        .encrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|e| SolariusError::Crypto(format!("AES-256-GCM encryption failed: {e}")))
}

/// Decrypts `ciphertext` with AES-256-GCM using `key`, `nonce`, and `aad`.
pub fn open_with_aad(
    key: &[u8; 32],
    nonce: &[u8; 12],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SolariusError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| SolariusError::Crypto(format!("cipher init failed: {e}")))?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| {
            SolariusError::Crypto("AES-256-GCM authentication or decryption failed".to_string())
        })?;
    Ok(Zeroizing::new(plaintext))
}

/// Wraps a 32-byte secret key using `kek` and a fresh random 12-byte nonce, returning
/// `base64(nonce || ciphertext_and_tag)`.
pub fn wrap_key(kek: &[u8; 32], key_to_wrap: &[u8; 32]) -> Result<String, SolariusError> {
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let ct = seal_with_aad(kek, &nonce, key_to_wrap, b"")?;

    let mut combined = Zeroizing::new(Vec::with_capacity(12 + ct.len()));
    combined.extend_from_slice(&nonce);
    combined.extend_from_slice(&ct);
    Ok(BASE64.encode(&*combined))
}

/// Unwraps a 32-byte secret key from `base64(nonce || ciphertext_and_tag)` using `kek`.
pub fn unwrap_key(kek: &[u8; 32], wrapped_b64: &str) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
    let raw = Zeroizing::new(
        BASE64
            .decode(wrapped_b64)
            .map_err(|e| SolariusError::Crypto(format!("invalid wrapped key base64: {e}")))?,
    );
    if raw.len() < 12 + 32 + 16 {
        return Err(SolariusError::Crypto(
            "wrapped key payload is too short".to_string(),
        ));
    }
    let nonce: [u8; 12] = raw[..12]
        .try_into()
        .map_err(|_| SolariusError::Crypto("invalid wrapped key nonce".to_string()))?;
    let pt = open_with_aad(kek, &nonce, &raw[12..], b"")?;
    if pt.len() != 32 {
        return Err(SolariusError::Crypto(
            "unwrapped key has unexpected length".to_string(),
        ));
    }
    let mut key = Zeroizing::new([0u8; 32]);
    key.copy_from_slice(&pt);
    Ok(key)
}

/// Generates a random 256-bit recovery key and its human-readable Crockford Base32 representation (`SOL-...`).
pub fn generate_recovery_key() -> (Zeroizing<[u8; 32]>, Zeroizing<String>) {
    let mut raw = Zeroizing::new([0u8; 32]);
    OsRng.fill_bytes(&mut *raw);

    let mut encoded = Zeroizing::new(String::with_capacity(68));
    encoded.push_str("SOL");

    let mut buffer: u16 = 0;
    let mut bits_left: u8 = 0;
    let mut char_count = 0usize;

    for &byte in raw.iter() {
        buffer = (buffer << 8) | u16::from(byte);
        bits_left += 8;
        while bits_left >= 5 {
            bits_left -= 5;
            let idx = ((buffer >> bits_left) & 0x1f) as usize;
            if char_count % 4 == 0 {
                encoded.push('-');
            }
            encoded.push(CROCKFORD_ALPHABET[idx] as char);
            char_count += 1;
        }
    }
    if bits_left > 0 {
        let idx = ((buffer << (5 - bits_left)) & 0x1f) as usize;
        if char_count % 4 == 0 {
            encoded.push('-');
        }
        encoded.push(CROCKFORD_ALPHABET[idx] as char);
    }

    (raw, encoded)
}

/// Parses a human-readable `SOL-...` Crockford Base32 recovery key back into 32 raw bytes.
pub fn parse_recovery_key(formatted: &str) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
    let trimmed = formatted.trim();
    let without_prefix = if trimmed
        .get(..4)
        .is_some_and(|p| p.eq_ignore_ascii_case("SOL-"))
    {
        &trimmed[4..]
    } else {
        trimmed
    };

    let mut clean = Zeroizing::new(String::with_capacity(RECOVERY_ENCODED_LEN));
    for ch in without_prefix.chars() {
        if ch == '-' || ch.is_whitespace() {
            continue;
        }
        clean.push(ch.to_ascii_uppercase());
    }

    if clean.len() != RECOVERY_ENCODED_LEN {
        return Err(SolariusError::InvalidCredentials(
            "invalid recovery key length".to_string(),
        ));
    }

    let mut out = Zeroizing::new([0u8; 32]);
    let mut buffer: u16 = 0;
    let mut bits_left: u8 = 0;
    let mut byte_idx = 0usize;

    for ch in clean.bytes() {
        let val = decode_crockford_char(ch)?;
        buffer = (buffer << 5) | u16::from(val);
        bits_left += 5;
        if bits_left >= 8 {
            bits_left -= 8;
            if byte_idx < 32 {
                out[byte_idx] = ((buffer >> bits_left) & 0xff) as u8;
                byte_idx += 1;
            }
        }
    }

    if byte_idx != 32 || (buffer & ((1 << bits_left) - 1)) != 0 {
        return Err(SolariusError::InvalidCredentials(
            "invalid recovery key checksum bits".to_string(),
        ));
    }

    Ok(out)
}

fn decode_crockford_char(ch: u8) -> Result<u8, SolariusError> {
    let normalized = match ch {
        b'O' => b'0',
        b'I' | b'L' => b'1',
        other => other,
    };
    CROCKFORD_ALPHABET
        .iter()
        .position(|&c| c == normalized)
        .map(|pos| pos as u8)
        .ok_or_else(|| {
            SolariusError::InvalidCredentials("invalid character in recovery key".to_string())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argon2id_kek_is_deterministic_for_same_password_and_salt() {
        let params = KdfParams {
            alg: ARGON2_ALG.to_string(),
            m_cost: 1024,
            t_cost: 1,
            p_cost: 1,
            salt_b64: "AAAAAAAAAAAAAAAAAAAAAA==".to_string(),
        };
        let salt = params.salt_bytes().unwrap();
        let k1 = derive_argon2id_kek("correct horse battery staple", &salt, &params).unwrap();
        let k2 = derive_argon2id_kek("correct horse battery staple", &salt, &params).unwrap();
        let k3 = derive_argon2id_kek("wrong password", &salt, &params).unwrap();
        assert_eq!(*k1, *k2);
        assert_ne!(*k1, *k3);
    }

    #[test]
    fn argon2id_kek_rejects_out_of_bounds_params_without_allocating() {
        let salt = [0u8; 16];
        let base = KdfParams {
            alg: ARGON2_ALG.to_string(),
            m_cost: 1024,
            t_cost: 1,
            p_cost: 1,
            salt_b64: "AAAAAAAAAAAAAAAAAAAAAA==".to_string(),
        };

        for bad_m in [0, 512, 1023, 1_048_577, u32::MAX] {
            let p = KdfParams {
                m_cost: bad_m,
                ..base.clone()
            };
            assert!(
                matches!(
                    derive_argon2id_kek("pw", &salt, &p),
                    Err(SolariusError::VaultFormat(_))
                ),
                "expected VaultFormat error for m_cost={bad_m}"
            );
        }

        for bad_t in [0, 65, u32::MAX] {
            let p = KdfParams {
                t_cost: bad_t,
                ..base.clone()
            };
            assert!(
                matches!(
                    derive_argon2id_kek("pw", &salt, &p),
                    Err(SolariusError::VaultFormat(_))
                ),
                "expected VaultFormat error for t_cost={bad_t}"
            );
        }

        for bad_p in [0, 65, u32::MAX] {
            let p = KdfParams {
                p_cost: bad_p,
                ..base.clone()
            };
            assert!(
                matches!(
                    derive_argon2id_kek("pw", &salt, &p),
                    Err(SolariusError::VaultFormat(_))
                ),
                "expected VaultFormat error for p_cost={bad_p}"
            );
        }
    }

    #[test]
    fn fido2_kek_changes_if_either_input_changes() {
        let a = [1u8; 32];
        let b = [2u8; 32];
        let c = [3u8; 32];
        let k1 = derive_fido2_kek(&a, &b).unwrap();
        let k2 = derive_fido2_kek(&a, &b).unwrap();
        let k3 = derive_fido2_kek(&a, &c).unwrap();
        let k4 = derive_fido2_kek(&c, &b).unwrap();
        assert_eq!(*k1, *k2);
        assert_ne!(*k1, *k3);
        assert_ne!(*k1, *k4);
    }

    #[test]
    fn seal_and_open_with_aad_roundtrip_and_rejects_wrong_aad_or_key() {
        let key = [42u8; 32];
        let wrong_key = [43u8; 32];
        let nonce = [7u8; 12];
        let pt = b"secret vault payload";
        let aad = b"SOLARIUS\x01\x00header";

        let ct = seal_with_aad(&key, &nonce, pt, aad).unwrap();
        let decrypted = open_with_aad(&key, &nonce, &ct, aad).unwrap();
        assert_eq!(decrypted.as_slice(), pt);

        assert!(matches!(
            open_with_aad(&wrong_key, &nonce, &ct, aad),
            Err(SolariusError::Crypto(_))
        ));
        assert!(matches!(
            open_with_aad(&key, &nonce, &ct, b"tampered-aad"),
            Err(SolariusError::Crypto(_))
        ));
    }

    #[test]
    fn wrap_and_unwrap_key_uses_fresh_nonce_and_roundtrips() {
        let kek = [9u8; 32];
        let mek = [11u8; 32];
        let w1 = wrap_key(&kek, &mek).unwrap();
        let w2 = wrap_key(&kek, &mek).unwrap();
        assert_ne!(w1, w2);

        let unwrapped = unwrap_key(&kek, &w1).unwrap();
        assert_eq!(*unwrapped, mek);
        assert!(matches!(
            unwrap_key(&[10u8; 32], &w1),
            Err(SolariusError::Crypto(_))
        ));
    }

    #[test]
    fn recovery_key_generate_and_parse_roundtrip() {
        let (raw, formatted) = generate_recovery_key();
        assert!(formatted.starts_with("SOL-"));
        let parsed = parse_recovery_key(&formatted).unwrap();
        assert_eq!(*parsed, *raw);

        // Lowercase and Crockford ambiguous chars (O->0, I/L->1) should parse
        let normalized_input = formatted.to_lowercase().replace('0', "o");
        let parsed_alias = parse_recovery_key(&normalized_input).unwrap();
        assert_eq!(*parsed_alias, *raw);

        assert!(parse_recovery_key("SOL-INVALID").is_err());
        assert!(matches!(
            parse_recovery_key("SOL\u{2013}XXXX"),
            Err(SolariusError::InvalidCredentials(_))
        ));
        assert!(matches!(
            parse_recovery_key("abcé"),
            Err(SolariusError::InvalidCredentials(_))
        ));
    }
}
