use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroize;

/// Current `.solarius` decrypted payload schema version.
pub const VAULT_SCHEMA_VERSION: u32 = 1;

/// Decrypted contents stored inside a `.solarius` vault envelope.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
pub struct VaultPayload {
    /// Schema version for forward compatibility (`1`).
    pub schema_version: u32,
    /// Hierarchical host groups.
    pub groups: Vec<HostGroup>,
    /// Saved SSH host definitions.
    pub hosts: Vec<HostEntry>,
    /// Embedded or referenced SSH keys.
    pub keys: Vec<SshKeyEntry>,
    /// TOFU-pinned SSH server host keys.
    pub known_hosts: Vec<KnownHostEntry>,
    /// User application preferences.
    pub settings: AppSettings,
}

impl Default for VaultPayload {
    fn default() -> Self {
        Self {
            schema_version: VAULT_SCHEMA_VERSION,
            groups: Vec::new(),
            hosts: Vec::new(),
            keys: Vec::new(),
            known_hosts: Vec::new(),
            settings: AppSettings::default(),
        }
    }
}

/// Logical folder/group organizing SSH hosts in the sidebar tree.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
pub struct HostGroup {
    /// Unique identifier for this group.
    #[zeroize(skip)]
    pub id: Uuid,
    /// Display name of the group.
    pub name: String,
    /// Optional parent group identifier for nested hierarchies.
    #[zeroize(skip)]
    pub parent_id: Option<Uuid>,
}

/// Saved SSH host connection profile.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
pub struct HostEntry {
    /// Unique identifier for this host.
    #[zeroize(skip)]
    pub id: Uuid,
    /// Optional containing group identifier.
    #[zeroize(skip)]
    pub group_id: Option<Uuid>,
    /// User-friendly host label.
    pub label: String,
    /// Hostname or IP address.
    pub hostname: String,
    /// SSH TCP port (typically `22`).
    pub port: u16,
    /// SSH login username.
    pub username: String,
    /// Authentication method for connecting to this host.
    pub auth: HostAuthMethod,
    /// Free-form notes associated with this host.
    pub notes: String,
    /// Searchable tags.
    pub tags: Vec<String>,
    /// Optional Prometheus exporter HTTP URL for live system metrics.
    #[serde(default)]
    pub metrics_url: Option<String>,
}

/// Authentication strategy for an SSH host entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostAuthMethod {
    /// Password authentication.
    Password {
        /// Plaintext SSH password (encrypted inside vault).
        password: String,
    },
    /// Key-based authentication referencing a key in `VaultPayload::keys`.
    Key {
        /// Identifier of the `SshKeyEntry` to authenticate with.
        #[zeroize(skip)]
        key_id: Uuid,
    },
    /// No pre-configured credentials (`none` / interactive fallback).
    None,
}

/// Keychain entry stored inside the vault.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
pub struct SshKeyEntry {
    /// Unique identifier for this key.
    #[zeroize(skip)]
    pub id: Uuid,
    /// User-friendly label for this key.
    pub label: String,
    /// Key material or security-key handle details.
    pub kind: SshKeyKind,
    /// RFC 3339 UTC creation timestamp.
    pub created_at_utc: String,
}

/// Kind of SSH credential stored in `SshKeyEntry`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SshKeyKind {
    /// Traditional PEM or OpenSSH private key stored inside the vault.
    PrivateKey {
        /// PEM or OpenSSH private key text.
        pem_or_openssh: String,
        /// Optional passphrase protecting the private key.
        passphrase: Option<String>,
    },
    /// Hardware FIDO2 security-key (`sk-*`) handle.
    Fido2Sk {
        /// Base64-encoded FIDO2 key handle.
        key_handle_b64: String,
        /// OpenSSH-formatted public key line.
        public_key_openssh: String,
        /// Relying Party ID (e.g. `"ssh:"`).
        rp_id: String,
        /// SSH application string (e.g. `"ssh:"`).
        application: String,
    },
    /// Delegate authentication to the local `SSH_AUTH_SOCK` agent.
    Agent,
}

/// Trust-On-First-Use (TOFU) pinned SSH server host key entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
pub struct KnownHostEntry {
    /// Target hostname or IP address.
    pub host: String,
    /// Target SSH port.
    pub port: u16,
    /// Public key algorithm name (e.g. `"ssh-ed25519"`).
    pub key_type: String,
    /// `SHA256:<base64>` fingerprint of the server public key.
    pub fingerprint_sha256: String,
    /// Base64-encoded wire public key blob.
    pub public_key_b64: String,
    /// RFC 3339 UTC timestamp when this host key was first accepted.
    pub first_seen_utc: String,
}

/// User interface and vault security preferences stored inside the vault.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
pub struct AppSettings {
    /// UI color theme (`dark` or `light`).
    pub theme: ThemeMode,
    /// UI language (`en` or `tr`).
    pub language: Language,
    /// Terminal monospace font family stack.
    pub font_family: String,
    /// Terminal font size in pixels.
    pub font_size: u16,
    /// Inactivity timeout in minutes before auto-locking the vault (`0` disables).
    pub auto_lock_minutes: u32,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: ThemeMode::Dark,
            language: Language::En,
            font_family: "JetBrains Mono, monospace".to_string(),
            font_size: 14,
            auto_lock_minutes: 15,
        }
    }
}

/// Application UI color theme.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    /// Dark theme (default).
    #[default]
    Dark,
    /// Light theme.
    Light,
}

/// Supported application UI language.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq, Zeroize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    /// English (default).
    #[default]
    En,
    /// Turkish.
    Tr,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_payload_roundtrip_preserves_all_fields() {
        let mut payload = VaultPayload::default();
        let group = HostGroup {
            id: Uuid::new_v4(),
            name: "Prod".into(),
            parent_id: None,
        };
        let key_id = Uuid::new_v4();
        let host = HostEntry {
            id: Uuid::new_v4(),
            group_id: Some(group.id),
            label: "web-01".into(),
            hostname: "10.0.0.5".into(),
            port: 22,
            username: "deploy".into(),
            auth: HostAuthMethod::Password {
                password: "secret".into(),
            },
            notes: String::new(),
            tags: vec!["linux".into()],
            metrics_url: None,
        };
        let key_host = HostEntry {
            id: Uuid::new_v4(),
            group_id: None,
            label: "db-01".into(),
            hostname: "10.0.0.6".into(),
            port: 2222,
            username: "admin".into(),
            auth: HostAuthMethod::Key { key_id },
            notes: "primary db".into(),
            tags: vec![],
            metrics_url: None,
        };
        let none_host = HostEntry {
            id: Uuid::new_v4(),
            group_id: None,
            label: "jump".into(),
            hostname: "10.0.0.7".into(),
            port: 22,
            username: "guest".into(),
            auth: HostAuthMethod::None,
            notes: String::new(),
            tags: vec![],
            metrics_url: None,
        };
        let private_key = SshKeyEntry {
            id: key_id,
            label: "deploy-ed25519".into(),
            kind: SshKeyKind::PrivateKey {
                pem_or_openssh: "-----BEGIN OPENSSH PRIVATE KEY-----".into(),
                passphrase: Some("key-pass".into()),
            },
            created_at_utc: "2026-12-09T00:00:00Z".into(),
        };
        let sk_key = SshKeyEntry {
            id: Uuid::new_v4(),
            label: "yubikey-sk".into(),
            kind: SshKeyKind::Fido2Sk {
                key_handle_b64: "aGFuZGxl".into(),
                public_key_openssh: "sk-ssh-ed25519@openssh.com AAAAC3...".into(),
                rp_id: "ssh:".into(),
                application: "ssh:".into(),
            },
            created_at_utc: "2026-12-09T00:00:00Z".into(),
        };
        let agent_key = SshKeyEntry {
            id: Uuid::new_v4(),
            label: "ssh-agent".into(),
            kind: SshKeyKind::Agent,
            created_at_utc: "2026-12-09T00:00:00Z".into(),
        };
        let known_host = KnownHostEntry {
            host: "10.0.0.5".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint_sha256: "SHA256:abcdef".into(),
            public_key_b64: "AAAAC3NzaC1lZDI1NTE5".into(),
            first_seen_utc: "2026-12-09T00:00:00Z".into(),
        };

        payload.groups.push(group);
        payload.hosts.extend([host, key_host, none_host]);
        payload.keys.extend([private_key, sk_key, agent_key]);
        payload.known_hosts.push(known_host);
        payload.settings = AppSettings {
            theme: ThemeMode::Light,
            language: Language::Tr,
            font_family: "Fira Code".into(),
            font_size: 16,
            auto_lock_minutes: 30,
        };

        let json = serde_json::to_string(&payload).unwrap();
        let decoded: VaultPayload = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, payload);
        assert_eq!(decoded.schema_version, 1);
        assert_eq!(decoded.hosts.len(), 3);
        assert_eq!(decoded.hosts[0].label, "web-01");
        assert_eq!(decoded.keys.len(), 3);
        assert_eq!(decoded.known_hosts.len(), 1);
    }

    #[test]
    fn vault_payload_defaults_match_spec() {
        let payload = VaultPayload::default();
        assert_eq!(payload.schema_version, 1);
        assert!(payload.groups.is_empty());
        assert!(payload.hosts.is_empty());
        assert!(payload.keys.is_empty());
        assert!(payload.known_hosts.is_empty());
        assert_eq!(payload.settings.theme, ThemeMode::Dark);
        assert_eq!(payload.settings.language, Language::En);
        assert_eq!(payload.settings.font_size, 14);
        assert_eq!(payload.settings.auto_lock_minutes, 15);
        assert!(!payload.settings.font_family.is_empty());
    }

    #[test]
    fn theme_and_language_serialize_as_lowercase() {
        assert_eq!(serde_json::to_string(&ThemeMode::Dark).unwrap(), "\"dark\"");
        assert_eq!(
            serde_json::to_string(&ThemeMode::Light).unwrap(),
            "\"light\""
        );
        assert_eq!(serde_json::to_string(&Language::En).unwrap(), "\"en\"");
        assert_eq!(serde_json::to_string(&Language::Tr).unwrap(), "\"tr\"");
    }

    #[test]
    fn v1_host_entry_without_metrics_url_deserializes_to_none() {
        let v1_json = r#"{
            "id": "11111111-1111-4111-8111-111111111111",
            "group_id": null,
            "label": "legacy-host",
            "hostname": "10.0.0.42",
            "port": 22,
            "username": "ubuntu",
            "auth": { "type": "none" },
            "notes": "v1 entry",
            "tags": ["prod"]
        }"#;
        let entry: HostEntry = serde_json::from_str(v1_json).unwrap();
        assert_eq!(entry.label, "legacy-host");
        assert_eq!(entry.metrics_url, None);
    }

    #[test]
    fn host_entry_metrics_url_roundtrips_and_zeroizes() {
        let mut entry = HostEntry {
            id: Uuid::new_v4(),
            group_id: None,
            label: "monitored-host".into(),
            hostname: "10.0.0.50".into(),
            port: 22,
            username: "ops".into(),
            auth: HostAuthMethod::None,
            notes: String::new(),
            tags: vec![],
            metrics_url: Some("http://127.0.0.1:9100/metrics".into()),
        };
        let json = serde_json::to_string(&entry).unwrap();
        let decoded: HostEntry = serde_json::from_str(&json).unwrap();
        assert_eq!(
            decoded.metrics_url.as_deref(),
            Some("http://127.0.0.1:9100/metrics")
        );
        entry.zeroize();
        assert!(entry.metrics_url.as_ref().is_none_or(|s| s.is_empty()));
    }
}
