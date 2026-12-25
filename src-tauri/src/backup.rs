use std::fs;
use std::io::Write;
use std::path::Path;

use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};

use crate::model::BackupInfo;
use crate::registry::{self, RegData};

pub const BACKUP_SCHEMA: u32 = 1;
const MAX_BACKUP_NAME_LEN: usize = 80;
const MAX_BACKUPS_SCANNED: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub tweak_id: String,
    pub key: String,
    pub registry_path: String,
    pub value_name: String,
    pub requires_admin: bool,
    pub existed: bool,
    pub before: Option<RegData>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFile {
    pub schema: u32,
    pub created_at: String,
    pub app_version: String,
    pub trigger: String,
    pub entries: Vec<BackupEntry>,
}

pub fn is_safe_backup_name(file: &str) -> bool {
    !file.is_empty()
        && file.len() <= MAX_BACKUP_NAME_LEN
        && file.starts_with("backup-")
        && file.ends_with(".json")
        && !file.contains("..")
        && file
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn unique_backup_name(dir: &Path, now: &DateTime<Local>) -> String {
    let stem = format!("backup-{}", now.format("%Y-%m-%d_%H-%M-%S"));
    let mut candidate = format!("{stem}.json");
    let mut counter = 2;
    while dir.join(&candidate).exists() {
        candidate = format!("{stem}-{counter}.json");
        counter += 1;
    }
    candidate
}

fn label_from_iso(created_at: &str) -> String {
    DateTime::parse_from_rfc3339(created_at)
        .map(|dt| dt.with_timezone(&Local).format("%d.%m.%Y %H:%M:%S").to_string())
        .unwrap_or_else(|_| created_at.to_string())
}

fn info_from_file(file: &str, backup: &BackupFile, size_bytes: u64) -> BackupInfo {
    let reg_file = file.strip_suffix(".json").map(|stem| format!("{stem}.reg"));
    BackupInfo {
        file: file.to_string(),
        reg_file,
        created_at: backup.created_at.clone(),
        created_label: label_from_iso(&backup.created_at),
        trigger: backup.trigger.clone(),
        entry_count: backup.entries.len(),
        existing_count: backup.entries.iter().filter(|e| e.existed).count(),
        needs_admin: backup.entries.iter().any(|e| e.requires_admin),
        size_bytes,
    }
}

fn escape_reg_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn hex_bytes(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join(",")
}

fn reg_value_line(name: &str, data: &RegData) -> String {
    match data {
        RegData::Dword(v) => format!("\"{name}\"=dword:{v:08x}"),
        RegData::Qword(v) => format!("\"{name}\"=hex(b):{}", hex_bytes(&v.to_le_bytes())),
        RegData::Sz(s) => format!("\"{name}\"=\"{}\"", escape_reg_string(s)),
        RegData::ExpandSz(s) => {
            let mut bytes: Vec<u8> = Vec::new();
            for unit in s.encode_utf16().chain(std::iter::once(0)) {
                bytes.extend_from_slice(&unit.to_le_bytes());
            }
            format!("\"{name}\"=hex(2):{}", hex_bytes(&bytes))
        }
        RegData::MultiSz(items) => {
            let mut bytes: Vec<u8> = Vec::new();
            for item in items {
                for unit in item.encode_utf16() {
                    bytes.extend_from_slice(&unit.to_le_bytes());
                }
                bytes.extend_from_slice(&0u16.to_le_bytes());
            }
            bytes.extend_from_slice(&0u16.to_le_bytes());
            format!("\"{name}\"=hex(7):{}", hex_bytes(&bytes))
        }
        RegData::Binary(bytes) => format!("\"{name}\"=hex:{}", hex_bytes(bytes)),
    }
}

pub fn build_reg_file(entries: &[BackupEntry]) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push("Windows Registry Editor Version 5.00".to_string());
    lines.push(String::new());
    lines.push("; Mouse Optimizer — снимок значений реестра до изменения.".to_string());
    lines.push("; Значения, отсутствовавшие до изменения, в файл не попадают и удаляются приложением при откате.".to_string());
    lines.push(String::new());

    let mut order: Vec<String> = Vec::new();
    for entry in entries {
        if !entry.existed {
            continue;
        }
        let Ok(full_key) = registry::full_key_name(&entry.registry_path) else {
            continue;
        };
        if !order.contains(&full_key) {
            order.push(full_key.clone());
        }
    }

    for full_key in order {
        lines.push(format!("[{full_key}]"));
        for entry in entries {
            if !entry.existed {
                continue;
            }
            if registry::full_key_name(&entry.registry_path).as_deref() != Ok(full_key.as_str()) {
                continue;
            }
            if let Some(value) = &entry.before {
                lines.push(reg_value_line(&entry.value_name, value));
            }
        }
        lines.push(String::new());
    }

    lines.join("\r\n")
}

pub fn save_backup(
    dir: &Path,
    trigger: &str,
    app_version: &str,
    entries: Vec<BackupEntry>,
) -> Result<BackupInfo, String> {
    fs::create_dir_all(dir)
        .map_err(|err| format!("Не удалось создать папку резервных копий {}: {err}", dir.display()))?;

    let now = Local::now();
    let file = unique_backup_name(dir, &now);
    let backup = BackupFile {
        schema: BACKUP_SCHEMA,
        created_at: now.to_rfc3339(),
        app_version: app_version.to_string(),
        trigger: trigger.to_string(),
        entries,
    };

    let json = serde_json::to_string_pretty(&backup)
        .map_err(|err| format!("Не удалось сериализовать резервную копию: {err}"))?;
    let path = dir.join(&file);
    fs::write(&path, json.as_bytes())
        .map_err(|err| format!("Не удалось записать резервную копию: {err}"))?;

    if let Some(reg_file) = file.strip_suffix(".json") {
        let _ = fs::write(dir.join(format!("{reg_file}.reg")), build_reg_file(&backup.entries));
    }

    let size_bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    Ok(info_from_file(&file, &backup, size_bytes))
}

pub fn load_backup(dir: &Path, file: &str) -> Result<BackupFile, String> {
    if !is_safe_backup_name(file) {
        return Err(format!("Недопустимое имя файла резервной копии: {file}"));
    }
    let path = dir.join(file);
    let text = fs::read_to_string(&path).map_err(|err| format!("Не удалось прочитать {file}: {err}"))?;
    let backup: BackupFile = serde_json::from_str(&text)
        .map_err(|err| format!("Повреждённый файл резервной копии {file}: {err}"))?;
    if backup.schema != BACKUP_SCHEMA {
        return Err(format!(
            "Неподдерживаемая версия формата резервной копии: {}",
            backup.schema
        ));
    }
    Ok(backup)
}

pub fn list_backups(dir: &Path) -> Vec<BackupInfo> {
    let mut out = Vec::new();
    let Ok(read_dir) = fs::read_dir(dir) else {
        return out;
    };
    for entry in read_dir.flatten().take(MAX_BACKUPS_SCANNED) {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_safe_backup_name(name) {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(backup) = serde_json::from_str::<BackupFile>(&text) else {
            continue;
        };
        if backup.schema != BACKUP_SCHEMA {
            continue;
        }
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        out.push(info_from_file(name, &backup, size));
    }
    out.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.file.cmp(&a.file)));
    out
}

pub fn find_oldest_entry(dir: &Path, tweak_id: &str) -> Option<(String, BackupEntry)> {
    let read_dir = fs::read_dir(dir).ok()?;
    let mut best: Option<(String, BackupFile, BackupEntry)> = None;
    for entry in read_dir.flatten().take(MAX_BACKUPS_SCANNED) {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
            continue;
        };
        if !is_safe_backup_name(&name) {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(backup) = serde_json::from_str::<BackupFile>(&text) else {
            continue;
        };
        if backup.schema != BACKUP_SCHEMA {
            continue;
        }
        let Some(found) = backup.entries.iter().find(|e| e.tweak_id == tweak_id).cloned() else {
            continue;
        };
        let replace = match &best {
            None => true,
            Some((best_file, best_backup, _)) => {
                (backup.created_at.as_str(), name.as_str()) < (best_backup.created_at.as_str(), best_file.as_str())
            }
        };
        if replace {
            best = Some((name, backup, found));
        }
    }
    best.map(|(file, _, entry)| (file, entry))
}

pub fn append_log(data_dir: &Path, line: &str) {
    let _ = fs::create_dir_all(data_dir);
    let path = data_dir.join("operations.log");
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let stamp = Local::now().format("%Y-%m-%d %H:%M:%S");
        let _ = writeln!(file, "[{stamp}] {line}");
    }
}
