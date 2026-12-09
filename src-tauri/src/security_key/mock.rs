use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use hmac::{Hmac, Mac};
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::error::SolariusError;
use crate::security_key::{
    Fido2CredentialInfo, Fido2SshKeyData, Fido2SshSignature, SecurityKeyProvider, SkAlgorithm,
};

type HmacSha256 = Hmac<Sha256>;

struct MockSshKey {
    algorithm: SkAlgorithm,
    rp_id: String,
    signing_key: SigningKey,
    counter: u32,
}

/// Deterministic in-memory mock implementation of [`SecurityKeyProvider`] for offline testing.
pub struct MockSecurityKeyProvider {
    device_label: String,
    device_secret: Zeroizing<[u8; 32]>,
    present: AtomicBool,
    credentials: Mutex<HashSet<Vec<u8>>>,
    ssh_keys: Mutex<HashMap<Vec<u8>, MockSshKey>>,
}

impl MockSecurityKeyProvider {
    /// Creates a mock security key that is initially present with a fresh random device secret.
    pub fn with_default_device(label: impl Into<String>) -> Self {
        let mut secret = Zeroizing::new([0u8; 32]);
        OsRng.fill_bytes(&mut *secret);
        Self {
            device_label: label.into(),
            device_secret: secret,
            present: AtomicBool::new(true),
            credentials: Mutex::new(HashSet::new()),
            ssh_keys: Mutex::new(HashMap::new()),
        }
    }

    /// Sets whether the mock security key is currently inserted/present.
    pub fn set_present(&self, present: bool) {
        self.present.store(present, Ordering::SeqCst);
    }

    /// Returns whether the mock security key is currently inserted/present.
    pub fn is_present(&self) -> bool {
        self.present.load(Ordering::SeqCst)
    }

    /// Returns the mock device label.
    pub fn device_label(&self) -> &str {
        &self.device_label
    }

    fn require_present(&self) -> Result<(), SolariusError> {
        if self.is_present() {
            Ok(())
        } else {
            Err(SolariusError::SecurityKeyFailed(format!(
                "security key '{}' is not present",
                self.device_label
            )))
        }
    }
}

fn encode_openssh_sk_ed25519(public_key: &[u8; 32], application: &str) -> String {
    const ALG: &[u8] = b"sk-ssh-ed25519@openssh.com";
    let app_bytes = application.as_bytes();
    let mut blob = Vec::with_capacity(4 + ALG.len() + 4 + 32 + 4 + app_bytes.len());
    blob.extend_from_slice(&(ALG.len() as u32).to_be_bytes());
    blob.extend_from_slice(ALG);
    blob.extend_from_slice(&(32u32).to_be_bytes());
    blob.extend_from_slice(public_key);
    blob.extend_from_slice(&(app_bytes.len() as u32).to_be_bytes());
    blob.extend_from_slice(app_bytes);
    format!("sk-ssh-ed25519@openssh.com {}", BASE64.encode(&blob))
}

#[async_trait]
impl SecurityKeyProvider for MockSecurityKeyProvider {
    async fn enroll_hmac_secret(&self, label: &str) -> Result<Fido2CredentialInfo, SolariusError> {
        self.require_present()?;

        let mut credential_id = vec![0u8; 32];
        OsRng.fill_bytes(&mut credential_id);

        let mut creds = self
            .credentials
            .lock()
            .map_err(|_| SolariusError::Internal("mock credential lock poisoned".to_string()))?;
        creds.insert(credential_id.clone());

        Ok(Fido2CredentialInfo {
            credential_id,
            label: label.to_string(),
        })
    }

    async fn evaluate_hmac_secret(
        &self,
        credential_id: &[u8],
        salt: &[u8; 32],
    ) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
        self.require_present()?;

        let creds = self
            .credentials
            .lock()
            .map_err(|_| SolariusError::Internal("mock credential lock poisoned".to_string()))?;
        if !creds.contains(credential_id) {
            return Err(SolariusError::SecurityKeyFailed(
                "credential ID not found on mock security key".to_string(),
            ));
        }

        let mut mac_key = Zeroizing::new(Vec::with_capacity(32 + credential_id.len()));
        mac_key.extend_from_slice(&*self.device_secret);
        mac_key.extend_from_slice(credential_id);

        let mut mac = HmacSha256::new_from_slice(&mac_key)
            .map_err(|e| SolariusError::Crypto(format!("HMAC-SHA256 init failed: {e}")))?;
        mac.update(salt);
        let result = mac.finalize().into_bytes();

        let mut out = Zeroizing::new([0u8; 32]);
        out.copy_from_slice(&result);
        Ok(out)
    }

    async fn generate_ssh_key(
        &self,
        algorithm: SkAlgorithm,
        rp_id: &str,
    ) -> Result<Fido2SshKeyData, SolariusError> {
        self.require_present()?;
        if algorithm != SkAlgorithm::Ed25519 {
            return Err(SolariusError::SecurityKeyFailed(
                "MockSecurityKeyProvider only supports Ed25519 SK keys".to_string(),
            ));
        }

        let mut key_handle = vec![0u8; 32];
        OsRng.fill_bytes(&mut key_handle);

        let mut seed = Zeroizing::new([0u8; 32]);
        OsRng.fill_bytes(&mut *seed);
        let signing_key = SigningKey::from_bytes(&seed);
        let verifying_bytes = signing_key.verifying_key().to_bytes();
        let public_key_openssh = encode_openssh_sk_ed25519(&verifying_bytes, rp_id);

        let mut keys = self
            .ssh_keys
            .lock()
            .map_err(|_| SolariusError::Internal("mock ssh key lock poisoned".to_string()))?;
        keys.insert(
            key_handle.clone(),
            MockSshKey {
                algorithm,
                rp_id: rp_id.to_string(),
                signing_key,
                counter: 0,
            },
        );

        Ok(Fido2SshKeyData {
            algorithm,
            key_handle,
            public_key_bytes: verifying_bytes.to_vec(),
            public_key_openssh,
            rp_id: rp_id.to_string(),
            application: rp_id.to_string(),
        })
    }

    async fn sign_ssh_challenge(
        &self,
        key_handle: &[u8],
        rp_id: &str,
        flags: u8,
        challenge: &[u8],
    ) -> Result<Fido2SshSignature, SolariusError> {
        self.require_present()?;

        let mut keys = self
            .ssh_keys
            .lock()
            .map_err(|_| SolariusError::Internal("mock ssh key lock poisoned".to_string()))?;
        let entry = keys.get_mut(key_handle).ok_or_else(|| {
            SolariusError::SecurityKeyFailed("SSH key handle not found on mock key".to_string())
        })?;
        if entry.rp_id != rp_id {
            return Err(SolariusError::SecurityKeyFailed(
                "SSH key rp_id mismatch".to_string(),
            ));
        }
        if entry.algorithm != SkAlgorithm::Ed25519 {
            return Err(SolariusError::SecurityKeyFailed(
                "unsupported mock SK algorithm".to_string(),
            ));
        }

        entry.counter = entry.counter.saturating_add(1);
        let counter = entry.counter;

        let rp_hash = Sha256::digest(rp_id.as_bytes());
        let challenge_hash = Sha256::digest(challenge);

        let mut signed_data = Vec::with_capacity(32 + 1 + 4 + 32);
        signed_data.extend_from_slice(&rp_hash);
        signed_data.push(flags);
        signed_data.extend_from_slice(&counter.to_be_bytes());
        signed_data.extend_from_slice(&challenge_hash);

        let sig = entry.signing_key.sign(&signed_data);
        Ok(Fido2SshSignature {
            signature: sig.to_bytes().to_vec(),
            flags,
            counter,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    #[tokio::test]
    async fn mock_hmac_secret_is_deterministic_and_respects_presence() {
        let mock = MockSecurityKeyProvider::with_default_device("Test Key");
        let cred = mock.enroll_hmac_secret("Primary").await.unwrap();
        let salt = [7u8; 32];

        let out1 = mock
            .evaluate_hmac_secret(&cred.credential_id, &salt)
            .await
            .unwrap();
        let out2 = mock
            .evaluate_hmac_secret(&cred.credential_id, &salt)
            .await
            .unwrap();
        assert_eq!(*out1, *out2);

        let out_other = mock
            .evaluate_hmac_secret(&cred.credential_id, &[8u8; 32])
            .await
            .unwrap();
        assert_ne!(*out1, *out_other);

        mock.set_present(false);
        assert!(matches!(
            mock.evaluate_hmac_secret(&cred.credential_id, &salt).await,
            Err(SolariusError::SecurityKeyFailed(_))
        ));
    }

    #[tokio::test]
    async fn mock_ssh_sk_signature_verifies_with_ed25519_dalek() {
        let mock = MockSecurityKeyProvider::with_default_device("Test Key");
        let sk_data = mock
            .generate_ssh_key(SkAlgorithm::Ed25519, "ssh:")
            .await
            .unwrap();
        assert!(sk_data
            .public_key_openssh
            .starts_with("sk-ssh-ed25519@openssh.com "));

        let challenge = b"ssh-auth-challenge-bytes";
        let sig = mock
            .sign_ssh_challenge(&sk_data.key_handle, "ssh:", 0x01, challenge)
            .await
            .unwrap();

        let vk_bytes: [u8; 32] = sk_data.public_key_bytes.try_into().unwrap();
        let vk = VerifyingKey::from_bytes(&vk_bytes).unwrap();
        let sig_bytes: [u8; 64] = sig.signature.try_into().unwrap();
        let signature = Signature::from_bytes(&sig_bytes);

        let mut signed_data = Vec::new();
        signed_data.extend_from_slice(&Sha256::digest(b"ssh:"));
        signed_data.push(sig.flags);
        signed_data.extend_from_slice(&sig.counter.to_be_bytes());
        signed_data.extend_from_slice(&Sha256::digest(challenge));

        vk.verify(&signed_data, &signature).unwrap();
    }
}
