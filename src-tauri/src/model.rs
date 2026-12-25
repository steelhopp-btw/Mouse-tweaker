use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryDef {
    pub id: String,
    pub title: String,
    pub short: String,
    pub subtitle: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TweakDef {
    pub id: String,
    pub category_id: String,
    pub key: String,
    pub value_name: String,
    pub registry_path: String,
    pub value_type: String,
    pub value: String,
    pub default_value: Option<String>,
    pub min: Option<i64>,
    pub max: Option<i64>,
    pub recommended: Option<i64>,
    pub description: String,
    pub effect: String,
    pub reboot: bool,
    #[serde(default)]
    pub requires_admin: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TweakManifestFile {
    pub categories: Vec<CategoryDef>,
    pub tweaks: Vec<TweakDef>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub categories: Vec<CategoryDef>,
    pub tweaks: Vec<TweakDef>,
    pub is_admin: bool,
    pub version: String,
    pub backup_dir: String,
    pub os: String,
    pub tweak_count: usize,
    pub admin_tweak_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TweakState {
    pub id: String,
    pub state: String,
    pub current: Option<String>,
    pub exists: bool,
    pub key_exists: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpResult {
    pub id: String,
    pub key: String,
    pub ok: bool,
    pub message: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub file: String,
    pub reg_file: Option<String>,
    pub created_at: String,
    pub created_label: String,
    pub trigger: String,
    pub entry_count: usize,
    pub existing_count: usize,
    pub needs_admin: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyReport {
    pub results: Vec<OpResult>,
    pub backup: Option<BackupInfo>,
    pub applied: usize,
    pub failed: usize,
    pub message: String,
    pub reboot_recommended: bool,
}
