#[cfg(feature = "hardware-fido2")]
mod hardware {
    use async_trait::async_trait;
    use ctap_hid_fido2::fidokey::{
        AssertionExtension, CredentialExtension, CredentialSupportedKeyType,
        GetAssertionArgsBuilder, MakeCredentialArgsBuilder,
    };
    use ctap_hid_fido2::{FidoKeyHidFactory, LibCfg};
    use rand::rngs::OsRng;
    use rand::RngCore;
    use zeroize::Zeroizing;

    use crate::error::SolariusError;
    use crate::security_key::{
        extract_raw_sk_pubkey, format_openssh_sk_public_key, Fido2CredentialInfo, Fido2SshKeyData,
        Fido2SshSignature, SecurityKeyProvider, SkAlgorithm,
    };

    const DEFAULT_VAULT_RP_ID: &str = "solarius.local";

    /// Hardware CTAP2/HID FIDO2 security key provider backed by `ctap-hid-fido2`.
    #[derive(Debug, Clone)]
    pub struct HardwareFido2Provider {
        rp_id: String,
    }

    impl Default for HardwareFido2Provider {
        fn default() -> Self {
            Self {
                rp_id: DEFAULT_VAULT_RP_ID.to_string(),
            }
        }
    }

    impl HardwareFido2Provider {
        /// Creates a new hardware FIDO2 provider scoped to `rp_id` for vault credentials.
        pub fn new(rp_id: impl Into<String>) -> Self {
            Self {
                rp_id: rp_id.into(),
            }
        }
    }

    #[async_trait]
    impl SecurityKeyProvider for HardwareFido2Provider {
        async fn enroll_hmac_secret(
            &self,
            label: &str,
        ) -> Result<Fido2CredentialInfo, SolariusError> {
            let rp_id = self.rp_id.clone();
            let label = label.to_string();
            tokio::task::spawn_blocking(move || {
                let device = FidoKeyHidFactory::create(&LibCfg::init()).map_err(|e| {
                    SolariusError::SecurityKeyFailed(format!("FIDO2 device unavailable: {e}"))
                })?;

                let mut challenge = [0u8; 32];
                OsRng.fill_bytes(&mut challenge);

                let args = MakeCredentialArgsBuilder::new(&rp_id, &challenge)
                    .without_pin_and_uv()
                    .extensions(&[CredentialExtension::HmacSecret(Some(true))])
                    .build();

                let attestation = device.make_credential_with_args(&args).map_err(|e| {
                    SolariusError::SecurityKeyFailed(format!("FIDO2 enrollment failed: {e}"))
                })?;

                Ok(Fido2CredentialInfo {
                    credential_id: attestation.credential_descriptor.id,
                    label,
                })
            })
            .await
            .map_err(|e| SolariusError::Internal(format!("FIDO2 task panicked: {e}")))?
        }

        async fn evaluate_hmac_secret(
            &self,
            credential_id: &[u8],
            salt: &[u8; 32],
        ) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
            let rp_id = self.rp_id.clone();
            let cred_id = credential_id.to_vec();
            let salt = *salt;

            tokio::task::spawn_blocking(move || {
                let device = FidoKeyHidFactory::create(&LibCfg::init()).map_err(|e| {
                    SolariusError::SecurityKeyFailed(format!("FIDO2 device unavailable: {e}"))
                })?;

                let mut challenge = [0u8; 32];
                OsRng.fill_bytes(&mut challenge);

                let args = GetAssertionArgsBuilder::new(&rp_id, &challenge)
                    .credential_id(&cred_id)
                    .without_pin_and_uv()
                    .extensions(&[AssertionExtension::HmacSecret(Some(salt))])
                    .build();

                let assertions = device.get_assertion_with_args(&args).map_err(|e| {
                    SolariusError::SecurityKeyFailed(format!("FIDO2 assertion failed: {e}"))
                })?;

                let first = assertions.into_iter().next().ok_or_else(|| {
                    SolariusError::SecurityKeyFailed("no FIDO2 assertion returned".to_string())
                })?;

                for ext in first.extensions {
                    if let AssertionExtension::HmacSecret(Some(secret)) = ext {
                        return Ok(Zeroizing::new(secret));
                    }
                }

                Err(SolariusError::SecurityKeyFailed(
                    "FIDO2 device did not return hmac-secret output".to_string(),
                ))
            })
            .await
            .map_err(|e| SolariusError::Internal(format!("FIDO2 task panicked: {e}")))?
        }

        async fn generate_ssh_key(
            &self,
            algorithm: SkAlgorithm,
            rp_id: &str,
        ) -> Result<Fido2SshKeyData, SolariusError> {
            let rp_id = rp_id.to_string();
            tokio::task::spawn_blocking(move || {
                let device = FidoKeyHidFactory::create(&LibCfg::init()).map_err(|e| {
                    SolariusError::SecurityKeyFailed(format!("FIDO2 device unavailable: {e}"))
                })?;

                let key_type = match algorithm {
                    SkAlgorithm::Ed25519 => CredentialSupportedKeyType::Ed25519,
                    SkAlgorithm::Ecdsa256 => CredentialSupportedKeyType::Ecdsa256,
                };

                let mut challenge = [0u8; 32];
                OsRng.fill_bytes(&mut challenge);

                let args = MakeCredentialArgsBuilder::new(&rp_id, &challenge)
                    .key_type(key_type)
                    .without_pin_and_uv()
                    .build();

                let attestation = device.make_credential_with_args(&args).map_err(|e| {
                    SolariusError::SecurityKeyFailed(format!("FIDO2 SSH keygen failed: {e}"))
                })?;

                let public_key_bytes =
                    extract_raw_sk_pubkey(algorithm, &attestation.credential_publickey.der)?;
                let public_key_openssh =
                    format_openssh_sk_public_key(algorithm, &public_key_bytes, &rp_id)?;

                Ok(Fido2SshKeyData {
                    algorithm,
                    key_handle: attestation.credential_descriptor.id,
                    public_key_bytes,
                    public_key_openssh,
                    rp_id: rp_id.clone(),
                    application: rp_id,
                })
            })
            .await
            .map_err(|e| SolariusError::Internal(format!("FIDO2 task panicked: {e}")))?
        }

        async fn sign_ssh_challenge(
            &self,
            key_handle: &[u8],
            rp_id: &str,
            _flags: u8,
            challenge: &[u8],
        ) -> Result<Fido2SshSignature, SolariusError> {
            let rp_id = rp_id.to_string();
            let key_handle = key_handle.to_vec();
            let challenge = challenge.to_vec();

            tokio::task::spawn_blocking(move || {
                let device = FidoKeyHidFactory::create(&LibCfg::init()).map_err(|e| {
                    SolariusError::SecurityKeyFailed(format!("FIDO2 device unavailable: {e}"))
                })?;

                let args = GetAssertionArgsBuilder::new(&rp_id, &challenge)
                    .credential_id(&key_handle)
                    .without_pin_and_uv()
                    .build();

                let assertions = device.get_assertion_with_args(&args).map_err(|e| {
                    SolariusError::SecurityKeyFailed(format!("FIDO2 SSH sign failed: {e}"))
                })?;

                let first = assertions.into_iter().next().ok_or_else(|| {
                    SolariusError::SecurityKeyFailed("no FIDO2 assertion returned".to_string())
                })?;

                Ok(Fido2SshSignature {
                    signature: first.signature,
                    flags: first.flags.as_u8(),
                    counter: first.sign_count,
                })
            })
            .await
            .map_err(|e| SolariusError::Internal(format!("FIDO2 task panicked: {e}")))?
        }
    }
}

#[cfg(feature = "hardware-fido2")]
pub use hardware::HardwareFido2Provider;
