use std::sync::Arc;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use russh::client::{AuthResult, Handle};
use russh::keys::agent::AgentIdentity;
use russh::keys::{decode_secret_key, Algorithm, HashAlg, PrivateKeyWithHashAlg, PublicKey};
use russh::Signer;
use zeroize::{Zeroize, Zeroizing};

use crate::error::SolariusError;
use crate::security_key::SecurityKeyProvider;
use crate::ssh::map_russh_error;
use crate::vault::manager::VaultManager;
use crate::vault::models::{HostAuthMethod, SshKeyKind};

/// FIDO2 User Presence (UP) flag requested when signing SSH challenges.
const FIDO2_FLAG_USER_PRESENCE: u8 = 0x01;

/// Authenticates an active `russh` client session using the configured [`HostAuthMethod`].
pub async fn authenticate_session<H: russh::client::Handler>(
    handle: &mut Handle<H>,
    username: &str,
    auth: &HostAuthMethod,
    vault: &VaultManager,
    sk_provider: &dyn SecurityKeyProvider,
) -> Result<(), SolariusError> {
    match auth {
        HostAuthMethod::None => {
            let result = handle
                .authenticate_none(username)
                .await
                .map_err(map_russh_error)?;
            ensure_auth_success(result, "SSH 'none' authentication rejected by server")
        }
        HostAuthMethod::Password { password } => {
            let password = Zeroizing::new(password.clone());
            let result = handle
                .authenticate_password(username, password.as_str())
                .await
                .map_err(map_russh_error)?;
            ensure_auth_success(result, "SSH password authentication rejected by server")
        }
        HostAuthMethod::Key { key_id } => {
            let mut keys = vault.list_keys().await?;
            let found_kind = keys
                .iter_mut()
                .find(|entry| entry.id == *key_id)
                .map(|entry| {
                    let mut placeholder = SshKeyKind::Agent;
                    std::mem::swap(&mut entry.kind, &mut placeholder);
                    placeholder
                });
            keys.zeroize();

            let mut kind = found_kind.ok_or_else(|| {
                SolariusError::SshAuthFailed(format!("SSH key '{key_id}' not found in vault"))
            })?;

            let res = authenticate_with_key_kind(handle, username, &mut kind, sk_provider).await;
            kind.zeroize();
            res
        }
    }
}

fn ensure_auth_success(result: AuthResult, failure_msg: &str) -> Result<(), SolariusError> {
    if result.success() {
        Ok(())
    } else {
        Err(SolariusError::SshAuthFailed(failure_msg.to_string()))
    }
}

async fn resolve_hash_alg<H: russh::client::Handler>(
    handle: &Handle<H>,
    algorithm: &Algorithm,
) -> Result<Option<HashAlg>, SolariusError> {
    if algorithm.clone().is_rsa() {
        Ok(handle
            .best_supported_rsa_hash()
            .await
            .map_err(map_russh_error)?
            .flatten())
    } else {
        Ok(None)
    }
}

async fn authenticate_with_key_kind<H: russh::client::Handler>(
    handle: &mut Handle<H>,
    username: &str,
    kind: &mut SshKeyKind,
    sk_provider: &dyn SecurityKeyProvider,
) -> Result<(), SolariusError> {
    match kind {
        SshKeyKind::PrivateKey {
            pem_or_openssh,
            passphrase,
        } => {
            let pem = Zeroizing::new(std::mem::take(pem_or_openssh));
            let pass = passphrase.take().map(Zeroizing::new);
            let private_key =
                decode_secret_key(pem.as_str(), pass.as_deref().map(String::as_str)).map_err(
                    |e| SolariusError::SshAuthFailed(format!("failed to decode private key: {e}")),
                )?;
            let hash_alg = resolve_hash_alg(handle, &private_key.algorithm()).await?;
            let result = handle
                .authenticate_publickey(
                    username,
                    PrivateKeyWithHashAlg::new(Arc::new(private_key), hash_alg),
                )
                .await
                .map_err(map_russh_error)?;
            ensure_auth_success(result, "SSH private key authentication rejected by server")
        }
        SshKeyKind::Fido2Sk {
            key_handle_b64,
            public_key_openssh,
            rp_id,
            application,
        } => {
            let key_handle = Zeroizing::new(BASE64.decode(key_handle_b64.as_str()).map_err(
                |e| SolariusError::SshAuthFailed(format!("invalid FIDO2 key handle base64: {e}")),
            )?);
            let public_key = PublicKey::from_openssh(public_key_openssh).map_err(|e| {
                SolariusError::SshAuthFailed(format!("invalid FIDO2 OpenSSH public key: {e}"))
            })?;
            let effective_rp_id = if rp_id.is_empty() {
                application.as_str()
            } else {
                rp_id.as_str()
            };

            let mut signer = Fido2SkSigner {
                sk_provider,
                key_handle: key_handle.to_vec(),
                rp_id: effective_rp_id.to_string(),
                flags: FIDO2_FLAG_USER_PRESENCE,
            };

            let result = handle
                .authenticate_publickey_with(username, public_key, None, &mut signer)
                .await
                .map_err(SolariusError::from)?;
            ensure_auth_success(result, "SSH FIDO2 security key authentication rejected by server")
        }
        SshKeyKind::Agent => authenticate_with_agent(handle, username).await,
    }
}

#[cfg(unix)]
async fn authenticate_with_agent<H: russh::client::Handler>(
    handle: &mut Handle<H>,
    username: &str,
) -> Result<(), SolariusError> {
    let agent = russh::keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(|e| {
            SolariusError::SshAuthFailed(format!("failed to connect to SSH agent: {e}"))
        })?;
    authenticate_with_agent_client(handle, username, agent).await
}

#[cfg(unix)]
async fn authenticate_with_agent_client<H, R>(
    handle: &mut Handle<H>,
    username: &str,
    mut agent: russh::keys::agent::client::AgentClient<R>,
) -> Result<(), SolariusError>
where
    H: russh::client::Handler,
    R: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let identities = agent.request_identities().await.map_err(|e| {
        SolariusError::SshAuthFailed(format!("failed to list SSH agent identities: {e}"))
    })?;
    if identities.is_empty() {
        return Err(SolariusError::SshAuthFailed(
            "SSH agent has no identities".to_string(),
        ));
    }

    for identity in identities {
        let hash_alg = resolve_hash_alg(handle, &identity.public_key().algorithm()).await?;
        match handle
            .authenticate_publickey_with(username, identity.public_key().into_owned(), hash_alg, &mut agent)
            .await
        {
            Ok(AuthResult::Success) => return Ok(()),
            Ok(AuthResult::Failure { .. }) => continue,
            Err(russh::AgentAuthError::Send(_)) => return Err(map_russh_error(russh::Error::SendError)),
            Err(russh::AgentAuthError::Key(e)) => {
                return Err(SolariusError::SshAuthFailed(format!(
                    "SSH agent signing failed: {e}"
                )));
            }
        }
    }

    Err(SolariusError::SshAuthFailed(
        "no SSH agent identity was accepted by the server".to_string(),
    ))
}

#[cfg(not(unix))]
async fn authenticate_with_agent<H: russh::client::Handler>(
    _handle: &mut Handle<H>,
    _username: &str,
) -> Result<(), SolariusError> {
    Err(SolariusError::SshAuthFailed(
        "SSH agent authentication via SSH_AUTH_SOCK is only supported on Unix platforms"
            .to_string(),
    ))
}

#[derive(Debug)]
enum Fido2SignerError {
    Send(russh::SendError),
    Solarius(SolariusError),
}

impl From<russh::SendError> for Fido2SignerError {
    fn from(err: russh::SendError) -> Self {
        Self::Send(err)
    }
}

impl From<Fido2SignerError> for SolariusError {
    fn from(err: Fido2SignerError) -> Self {
        match err {
            Fido2SignerError::Send(_) => map_russh_error(russh::Error::SendError),
            Fido2SignerError::Solarius(e) => e,
        }
    }
}

struct Fido2SkSigner<'a> {
    sk_provider: &'a dyn SecurityKeyProvider,
    key_handle: Vec<u8>,
    rp_id: String,
    flags: u8,
}

impl Drop for Fido2SkSigner<'_> {
    fn drop(&mut self) {
        self.key_handle.zeroize();
    }
}

impl Signer for Fido2SkSigner<'_> {
    type Error = Fido2SignerError;

    async fn auth_sign(
        &mut self,
        key: &AgentIdentity,
        _hash_alg: Option<HashAlg>,
        mut to_sign: Vec<u8>,
    ) -> Result<Vec<u8>, Self::Error> {
        let alg = key.public_key().algorithm();
        let sig = self
            .sk_provider
            .sign_ssh_challenge(&self.key_handle, &self.rp_id, self.flags, &to_sign)
            .await
            .map_err(Fido2SignerError::Solarius)?;

        let sig_bytes = encode_sk_signature_payload(&alg, &sig.signature)
            .map_err(Fido2SignerError::Solarius)?;
        append_ssh_sk_signature(
            &mut to_sign,
            alg.as_str(),
            &sig_bytes,
            sig.flags,
            sig.counter,
        );
        Ok(to_sign)
    }
}

/// Converts raw FIDO2 signature bytes into the inner signature blob expected by OpenSSH `sk-*`.
fn encode_sk_signature_payload(
    alg: &Algorithm,
    raw_sig: &[u8],
) -> Result<Vec<u8>, SolariusError> {
    match alg {
        Algorithm::SkEd25519 => Ok(raw_sig.to_vec()),
        Algorithm::SkEcdsaSha2NistP256 => {
            // Hardware authenticators return ASN.1 DER SEQUENCE { INTEGER r, INTEGER s }.
            // OpenSSH `sk-ecdsa-sha2-nistp256@openssh.com` encodes the signature blob as
            // `mpint r || mpint s`. If the input is already non-DER, pass it through.
            if raw_sig.first() == Some(&0x30) {
                der_ecdsa_to_ssh_mpints(raw_sig)
            } else {
                Ok(raw_sig.to_vec())
            }
        }
        other => Err(SolariusError::SshAuthFailed(format!(
            "unsupported FIDO2 SK algorithm: {other}"
        ))),
    }
}

fn der_ecdsa_to_ssh_mpints(der: &[u8]) -> Result<Vec<u8>, SolariusError> {
    let err = || SolariusError::SshAuthFailed("invalid DER ECDSA signature from FIDO2 key".into());
    if der.len() < 8 || der[0] != 0x30 {
        return Err(err());
    }
    let seq_len = der[1] as usize;
    if 2 + seq_len != der.len() {
        return Err(err());
    }
    let body = &der[2..2 + seq_len];
    if body.len() < 4 || body[0] != 0x02 {
        return Err(err());
    }
    let r_len = body[1] as usize;
    if 2 + r_len + 2 > body.len() {
        return Err(err());
    }
    let r = &body[2..2 + r_len];
    let rest = &body[2 + r_len..];
    if rest[0] != 0x02 {
        return Err(err());
    }
    let s_len = rest[1] as usize;
    if 2 + s_len != rest.len() {
        return Err(err());
    }
    let s = &rest[2..2 + s_len];

    let mut out = Vec::with_capacity(8 + r.len() + s.len());
    push_ssh_bytes(&mut out, r);
    push_ssh_bytes(&mut out, s);
    Ok(out)
}

fn push_ssh_bytes(buf: &mut Vec<u8>, data: &[u8]) {
    buf.extend_from_slice(&(data.len() as u32).to_be_bytes());
    buf.extend_from_slice(data);
}

fn append_ssh_sk_signature(
    out: &mut Vec<u8>,
    alg_name: &str,
    sig_bytes: &[u8],
    flags: u8,
    counter: u32,
) {
    let alg_bytes = alg_name.as_bytes();
    let inner_len = 4 + alg_bytes.len() + 4 + sig_bytes.len() + 1 + 4;
    out.extend_from_slice(&(inner_len as u32).to_be_bytes());
    out.extend_from_slice(&(alg_bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(alg_bytes);
    out.extend_from_slice(&(sig_bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(sig_bytes);
    out.push(flags);
    out.extend_from_slice(&counter.to_be_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    use russh::client;
    use russh::keys::{Algorithm, PrivateKey, PublicKeyOrCertificate};
    use tempfile::tempdir;
    use uuid::Uuid;

    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::security_key::SkAlgorithm;
    use crate::ssh::test_server::{TestOsRng, TestServerConfig, TestSshServer};
    use crate::vault::models::SshKeyEntry;

    struct AcceptAnyHostKey;

    impl client::Handler for AcceptAnyHostKey {
        type Error = russh::Error;

        async fn check_server_key(
            &mut self,
            _server_public_key: &PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    async fn create_unlocked_vault(
        dir: &std::path::Path,
        sk_provider: Arc<dyn SecurityKeyProvider>,
    ) -> VaultManager {
        let vault_path = dir.join("test.solarius");
        let manager = VaultManager::new(vault_path, sk_provider);
        manager
            .create("master-password-123")
            .await
            .expect("create test vault");
        manager
    }

    async fn connect_test_client(addr: std::net::SocketAddr) -> Handle<AcceptAnyHostKey> {
        let config = Arc::new(client::Config::default());
        client::connect(config, addr, AcceptAnyHostKey)
            .await
            .expect("connect to TestSshServer")
    }

    #[tokio::test]
    async fn authenticates_with_password_and_private_key() {
        let private_key =
            PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519).expect("generate Ed25519 key");
        let public_key = private_key.public_key().clone();
        let pem = private_key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .expect("encode OpenSSH private key");

        let (addr, _server) = TestSshServer::spawn(TestServerConfig {
            username: "alice".to_string(),
            password: Some("correct-horse".to_string()),
            authorized_keys: vec![public_key],
            host_key: None,
            allow_none_auth: false,
        })
        .await;

        let dir = tempdir().expect("tempdir");
        let sk_provider = Arc::new(MockSecurityKeyProvider::with_default_device("test-sk"));
        let vault = create_unlocked_vault(dir.path(), sk_provider.clone()).await;

        // 1. Password auth succeeds
        let mut handle = connect_test_client(addr).await;
        let res = authenticate_session(
            &mut handle,
            "alice",
            &HostAuthMethod::Password {
                password: "correct-horse".to_string(),
            },
            &vault,
            sk_provider.as_ref(),
        )
        .await;
        assert!(res.is_ok(), "expected password auth to succeed: {res:?}");

        // 2. Wrong password returns SshAuthFailed
        let mut handle = connect_test_client(addr).await;
        let err = authenticate_session(
            &mut handle,
            "alice",
            &HostAuthMethod::Password {
                password: "wrong-password".to_string(),
            },
            &vault,
            sk_provider.as_ref(),
        )
        .await
        .expect_err("expected wrong password to fail");
        assert!(
            matches!(err, SolariusError::SshAuthFailed(_)),
            "expected SshAuthFailed, got {err:?}"
        );

        // 3. PrivateKey auth succeeds
        let key_id = Uuid::new_v4();
        vault
            .upsert_key(SshKeyEntry {
                id: key_id,
                label: "alice-ed25519".to_string(),
                kind: SshKeyKind::PrivateKey {
                    pem_or_openssh: pem.to_string(),
                    passphrase: None,
                },
                created_at_utc: "2026-12-09T00:00:00Z".to_string(),
            })
            .await
            .expect("store key in vault");

        let mut handle = connect_test_client(addr).await;
        let res = authenticate_session(
            &mut handle,
            "alice",
            &HostAuthMethod::Key { key_id },
            &vault,
            sk_provider.as_ref(),
        )
        .await;
        assert!(res.is_ok(), "expected private key auth to succeed: {res:?}");
    }

    #[tokio::test]
    async fn authenticates_with_encrypted_private_key_and_rejects_missing_key() {
        let private_key =
            PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519).expect("generate Ed25519 key");
        let public_key = private_key.public_key().clone();
        let encrypted_pem = private_key
            .encrypt(&mut TestOsRng, "key-passphrase")
            .expect("encrypt private key")
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .expect("encode encrypted OpenSSH private key");

        let (addr, _server) = TestSshServer::spawn(TestServerConfig {
            username: "carol".to_string(),
            password: None,
            authorized_keys: vec![public_key],
            host_key: None,
            allow_none_auth: false,
        })
        .await;

        let dir = tempdir().expect("tempdir");
        let sk_provider = Arc::new(MockSecurityKeyProvider::with_default_device("test-sk"));
        let vault = create_unlocked_vault(dir.path(), sk_provider.clone()).await;

        let key_id = Uuid::new_v4();
        vault
            .upsert_key(SshKeyEntry {
                id: key_id,
                label: "carol-encrypted".to_string(),
                kind: SshKeyKind::PrivateKey {
                    pem_or_openssh: encrypted_pem.to_string(),
                    passphrase: Some("key-passphrase".to_string()),
                },
                created_at_utc: "2026-12-09T00:00:00Z".to_string(),
            })
            .await
            .expect("store encrypted key in vault");

        let mut handle = connect_test_client(addr).await;
        let res = authenticate_session(
            &mut handle,
            "carol",
            &HostAuthMethod::Key { key_id },
            &vault,
            sk_provider.as_ref(),
        )
        .await;
        assert!(
            res.is_ok(),
            "expected encrypted private key auth to succeed: {res:?}"
        );

        let mut handle = connect_test_client(addr).await;
        let err = authenticate_session(
            &mut handle,
            "carol",
            &HostAuthMethod::Key {
                key_id: Uuid::new_v4(),
            },
            &vault,
            sk_provider.as_ref(),
        )
        .await
        .expect_err("expected missing key_id to fail");
        assert!(
            matches!(err, SolariusError::SshAuthFailed(_)),
            "expected SshAuthFailed, got {err:?}"
        );
    }

    #[tokio::test]
    async fn authenticates_with_fido2_sk_via_mock_provider() {
        let sk_provider = Arc::new(MockSecurityKeyProvider::with_default_device("mock-yubikey"));
        let sk_key = sk_provider
            .generate_ssh_key(SkAlgorithm::Ed25519, "ssh:")
            .await
            .expect("generate mock FIDO2 SK key");

        let public_key = PublicKey::from_openssh(&sk_key.public_key_openssh)
            .expect("parse SK OpenSSH public key");

        let (addr, _server) = TestSshServer::spawn(TestServerConfig {
            username: "bob".to_string(),
            password: None,
            authorized_keys: vec![public_key],
            host_key: None,
            allow_none_auth: false,
        })
        .await;

        let dir = tempdir().expect("tempdir");
        let vault = create_unlocked_vault(dir.path(), sk_provider.clone()).await;

        let key_id = Uuid::new_v4();
        vault
            .upsert_key(SshKeyEntry {
                id: key_id,
                label: "bob-fido2".to_string(),
                kind: SshKeyKind::Fido2Sk {
                    key_handle_b64: BASE64.encode(&sk_key.key_handle),
                    public_key_openssh: sk_key.public_key_openssh.clone(),
                    rp_id: sk_key.rp_id.clone(),
                    application: sk_key.application.clone(),
                },
                created_at_utc: "2026-12-09T00:00:00Z".to_string(),
            })
            .await
            .expect("store FIDO2 SK key in vault");

        let mut handle = connect_test_client(addr).await;
        let res = authenticate_session(
            &mut handle,
            "bob",
            &HostAuthMethod::Key { key_id },
            &vault,
            sk_provider.as_ref(),
        )
        .await;
        assert!(res.is_ok(), "expected FIDO2 SK auth to succeed: {res:?}");
    }

    #[test]
    fn der_ecdsa_to_ssh_mpints_converts_valid_der() {
        // SEQUENCE(len=8): INTEGER(len=2, 0x01, 0x02), INTEGER(len=2, 0x03, 0x04)
        let der = [0x30, 0x08, 0x02, 0x02, 0x01, 0x02, 0x02, 0x02, 0x03, 0x04];
        let mpints = der_ecdsa_to_ssh_mpints(&der).expect("convert DER");
        assert_eq!(
            mpints,
            vec![0, 0, 0, 2, 0x01, 0x02, 0, 0, 0, 2, 0x03, 0x04]
        );
    }

    #[test]
    fn der_ecdsa_to_ssh_mpints_rejects_trailing_bytes() {
        let der = [0x30, 0x08, 0x02, 0x02, 0x01, 0x02, 0x02, 0x02, 0x03, 0x04, 0xFF];
        let err = der_ecdsa_to_ssh_mpints(&der).expect_err("trailing byte must be rejected");
        assert!(matches!(err, SolariusError::SshAuthFailed(_)));
    }

    #[test]
    fn encode_sk_signature_payload_handles_sk_ecdsa_der_and_raw() {
        let der = [0x30, 0x08, 0x02, 0x02, 0x01, 0x02, 0x02, 0x02, 0x03, 0x04];
        let encoded = encode_sk_signature_payload(&Algorithm::SkEcdsaSha2NistP256, &der)
            .expect("encode DER SkEcdsaSha2NistP256");
        assert_eq!(
            encoded,
            vec![0, 0, 0, 2, 0x01, 0x02, 0, 0, 0, 2, 0x03, 0x04]
        );

        let already_mpints = [0, 0, 0, 2, 0x01, 0x02, 0, 0, 0, 2, 0x03, 0x04];
        let passthrough =
            encode_sk_signature_payload(&Algorithm::SkEcdsaSha2NistP256, &already_mpints)
                .expect("passthrough non-DER SkEcdsaSha2NistP256");
        assert_eq!(passthrough, already_mpints);
    }

    #[tokio::test]
    async fn authenticates_with_none_auth_method() {
        let dir = tempdir().expect("tempdir");
        let sk_provider = Arc::new(MockSecurityKeyProvider::with_default_device("test-sk"));
        let vault = create_unlocked_vault(dir.path(), sk_provider.clone()).await;

        let (allowed_addr, _allowed_srv) = TestSshServer::spawn(TestServerConfig {
            username: "anon".to_string(),
            password: None,
            authorized_keys: Vec::new(),
            host_key: None,
            allow_none_auth: true,
        })
        .await;

        let mut handle = connect_test_client(allowed_addr).await;
        let res = authenticate_session(
            &mut handle,
            "anon",
            &HostAuthMethod::None,
            &vault,
            sk_provider.as_ref(),
        )
        .await;
        assert!(res.is_ok(), "expected 'none' auth to succeed: {res:?}");

        let (denied_addr, _denied_srv) = TestSshServer::spawn(TestServerConfig {
            username: "anon".to_string(),
            password: None,
            authorized_keys: Vec::new(),
            host_key: None,
            allow_none_auth: false,
        })
        .await;

        let mut handle = connect_test_client(denied_addr).await;
        let err = authenticate_session(
            &mut handle,
            "anon",
            &HostAuthMethod::None,
            &vault,
            sk_provider.as_ref(),
        )
        .await
        .expect_err("expected 'none' auth to be rejected");
        assert!(matches!(err, SolariusError::SshAuthFailed(_)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn authenticate_with_agent_client_falls_back_and_succeeds() {
        use ed25519_dalek::{Signer as DalekSigner, SigningKey};
        use rand::RngCore;
        use russh::keys::ssh_key::public::Ed25519PublicKey;
        use russh::keys::PublicKeyBase64;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        fn make_ed25519_identity() -> (SigningKey, PublicKey, Vec<u8>) {
            let mut seed = [0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut seed);
            let signing_key = SigningKey::from_bytes(&seed);
            let pubkey = PublicKey::from(Ed25519PublicKey(signing_key.verifying_key().to_bytes()));
            let blob = pubkey.public_key_bytes();
            (signing_key, pubkey, blob)
        }

        fn read_ssh_string(buf: &[u8], offset: &mut usize) -> Vec<u8> {
            let len = u32::from_be_bytes(buf[*offset..*offset + 4].try_into().unwrap()) as usize;
            *offset += 4;
            let slice = buf[*offset..*offset + len].to_vec();
            *offset += len;
            slice
        }

        async fn spawn_mock_agent(
            keys: Vec<(SigningKey, Vec<u8>)>,
        ) -> russh::keys::agent::client::AgentClient<tokio::io::DuplexStream> {
            let (client_stream, mut server_stream) = tokio::io::duplex(8192);
            tokio::spawn(async move {
                while let Ok(pkt_len) = server_stream.read_u32().await {
                    let mut pkt = vec![0u8; pkt_len as usize];
                    if server_stream.read_exact(&mut pkt).await.is_err() {
                        break;
                    }
                    let msg_type = pkt[0];
                    let mut resp = Vec::new();
                    match msg_type {
                        11 => {
                            // SSH_AGENTC_REQUEST_IDENTITIES -> SSH_AGENT_IDENTITIES_ANSWER (12)
                            resp.push(12u8);
                            resp.extend_from_slice(&(keys.len() as u32).to_be_bytes());
                            for (_, blob) in &keys {
                                push_ssh_bytes(&mut resp, blob);
                                push_ssh_bytes(&mut resp, b"mock-agent-key");
                            }
                        }
                        13 => {
                            // SSH_AGENTC_SIGN_REQUEST -> SSH_AGENT_SIGN_RESPONSE (14)
                            let mut off = 1;
                            let req_blob = read_ssh_string(&pkt, &mut off);
                            let data = read_ssh_string(&pkt, &mut off);
                            let Some((sk, _)) = keys.iter().find(|(_, b)| *b == req_blob) else {
                                resp.push(5u8); // SSH_AGENT_FAILURE
                                let _ = server_stream.write_u32(resp.len() as u32).await;
                                let _ = server_stream.write_all(&resp).await;
                                continue;
                            };
                            let sig = sk.sign(&data).to_bytes();
                            let mut sig_blob = Vec::new();
                            push_ssh_bytes(&mut sig_blob, b"ssh-ed25519");
                            push_ssh_bytes(&mut sig_blob, &sig);
                            resp.push(14u8);
                            push_ssh_bytes(&mut resp, &sig_blob);
                        }
                        _ => {
                            resp.push(5u8);
                        }
                    }
                    if server_stream.write_u32(resp.len() as u32).await.is_err() {
                        break;
                    }
                    if server_stream.write_all(&resp).await.is_err() {
                        break;
                    }
                }
            });
            russh::keys::agent::client::AgentClient::connect(client_stream)
        }

        let (rejected_sk, _rejected_pub, rejected_blob) = make_ed25519_identity();
        let (accepted_sk, accepted_pub, accepted_blob) = make_ed25519_identity();

        let (addr, _server) = TestSshServer::spawn(TestServerConfig {
            username: "agentuser".to_string(),
            password: None,
            authorized_keys: vec![accepted_pub],
            host_key: None,
            allow_none_auth: false,
        })
        .await;

        // 1. First key is rejected by server, falls back to second key and succeeds.
        let agent = spawn_mock_agent(vec![
            (rejected_sk.clone(), rejected_blob.clone()),
            (accepted_sk, accepted_blob),
        ])
        .await;
        let mut handle = connect_test_client(addr).await;
        let res = authenticate_with_agent_client(&mut handle, "agentuser", agent).await;
        assert!(
            res.is_ok(),
            "expected agent auth to fall back to second key and succeed: {res:?}"
        );

        // 2. Agent with only unaccepted key fails with SshAuthFailed.
        let agent_reject = spawn_mock_agent(vec![(rejected_sk, rejected_blob)]).await;
        let mut handle = connect_test_client(addr).await;
        let err = authenticate_with_agent_client(&mut handle, "agentuser", agent_reject)
            .await
            .expect_err("expected agent auth with unaccepted key to fail");
        assert!(matches!(err, SolariusError::SshAuthFailed(_)));
    }
}
