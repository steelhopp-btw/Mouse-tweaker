use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use tauri::State;

use crate::backup::{self, BackupEntry};
use crate::manifest::CatalogData;
use crate::model::{ApplyReport, BackupInfo, Catalog, OpResult, TweakDef, TweakState};
use crate::registry::{self, RegData};

pub struct AppState {
    pub catalog: CatalogData,
    pub backup_dir: PathBuf,
    pub data_dir: PathBuf,
    pub version: String,
}

impl AppState {
    fn tweak(&self, id: &str) -> Option<&TweakDef> {
        self.catalog.index.get(id).map(|&i| &self.catalog.tweaks[i])
    }
}

#[cfg(windows)]
pub fn is_admin() -> bool {
    unsafe { windows_sys::Win32::UI::Shell::IsUserAnAdmin() != 0 }
}

#[cfg(not(windows))]
pub fn is_admin() -> bool {
    false
}

pub fn effective_value(tweak: &TweakDef, overrides: &HashMap<String, String>) -> Result<RegData, String> {
    match tweak.value_type.as_str() {
        "dword" => {
            let raw = overrides
                .get(&tweak.id)
                .map(String::as_str)
                .unwrap_or(tweak.value.as_str())
                .trim();
            let parsed: u32 = raw
                .parse()
                .map_err(|_| format!("Некорректное числовое значение «{raw}»"))?;
            if tweak.min.is_some() || tweak.max.is_some() {
                let min = tweak.min.unwrap_or(0);
                let max = tweak.max.unwrap_or(u32::MAX as i64);
                let as_i64 = i64::from(parsed);
                if as_i64 < min || as_i64 > max {
                    return Err(format!(
                        "Значение {parsed} вне допустимого диапазона {min}–{max}"
                    ));
                }
            }
            Ok(RegData::Dword(parsed))
        }
        "sz" => {
            let raw = overrides
                .get(&tweak.id)
                .cloned()
                .unwrap_or_else(|| tweak.value.clone());
            Ok(RegData::Sz(raw))
        }
        other => Err(format!("Неподдерживаемый тип значения: {other}")),
    }
}

fn manifest_target(tweak: &TweakDef) -> Option<RegData> {
    effective_value(tweak, &HashMap::new()).ok()
}

pub fn compute_state(tweak: &TweakDef, target: &RegData) -> TweakState {
    match registry::read_value(&tweak.registry_path, &tweak.value_name) {
        Ok(Some(actual)) => {
            let applied = registry::matches_target(&actual, target);
            TweakState {
                id: tweak.id.clone(),
                state: if applied { "applied" } else { "default" }.to_string(),
                current: Some(actual.display()),
                exists: true,
                key_exists: true,
                error: None,
            }
        }
        Ok(None) => TweakState {
            id: tweak.id.clone(),
            state: "not_found".to_string(),
            current: None,
            exists: false,
            key_exists: registry::key_exists(&tweak.registry_path),
            error: None,
        },
        Err(err) => TweakState {
            id: tweak.id.clone(),
            state: "unknown".to_string(),
            current: None,
            exists: false,
            key_exists: registry::key_exists(&tweak.registry_path),
            error: Some(err),
        },
    }
}

fn state_string(tweak: &TweakDef) -> String {
    match manifest_target(tweak) {
        Some(target) => compute_state(tweak, &target).state,
        None => "unknown".to_string(),
    }
}

fn friendly_error(err: &str) -> String {
    let lower = err.to_ascii_lowercase();
    if lower.contains("отказано в доступе") || lower.contains("access is denied") || lower.contains("os error 5") {
        "Отказано в доступе: требуются права администратора".to_string()
    } else {
        err.to_string()
    }
}

fn failure(id: &str, key: &str, message: String, state: &str) -> OpResult {
    OpResult {
        id: id.to_string(),
        key: key.to_string(),
        ok: false,
        message,
        state: state.to_string(),
    }
}

fn empty_report(message: impl Into<String>) -> ApplyReport {
    ApplyReport {
        results: Vec::new(),
        backup: None,
        applied: 0,
        failed: 0,
        message: message.into(),
        reboot_recommended: false,
    }
}

#[tauri::command]
pub fn get_catalog(state: State<'_, AppState>) -> Catalog {
    Catalog {
        categories: state.catalog.categories.clone(),
        tweaks: state.catalog.tweaks.clone(),
        is_admin: is_admin(),
        version: state.version.clone(),
        backup_dir: state.backup_dir.to_string_lossy().to_string(),
        os: "Windows".to_string(),
        tweak_count: state.catalog.tweaks.len(),
        admin_tweak_count: state.catalog.admin_tweak_count,
    }
}

#[tauri::command]
pub fn get_statuses(
    state: State<'_, AppState>,
    overrides: Option<HashMap<String, String>>,
) -> Vec<TweakState> {
    compute_statuses(&state, overrides.as_ref())
}

pub fn compute_statuses(
    state: &AppState,
    overrides: Option<&HashMap<String, String>>,
) -> Vec<TweakState> {
    let empty = HashMap::new();
    let ov = overrides.unwrap_or(&empty);
    state
        .catalog
        .tweaks
        .iter()
        .map(|tweak| match effective_value(tweak, ov) {
            Ok(target) => compute_state(tweak, &target),
            Err(err) => TweakState {
                id: tweak.id.clone(),
                state: "unknown".to_string(),
                current: None,
                exists: false,
                key_exists: registry::key_exists(&tweak.registry_path),
                error: Some(err),
            },
        })
        .collect()
}

#[tauri::command]
pub fn apply_tweaks(
    state: State<'_, AppState>,
    ids: Vec<String>,
    overrides: Option<HashMap<String, String>>,
) -> ApplyReport {
    apply_tweaks_inner(&state, ids, overrides)
}

pub fn apply_tweaks_inner(
    state: &AppState,
    ids: Vec<String>,
    overrides: Option<HashMap<String, String>>,
) -> ApplyReport {
    let empty = HashMap::new();
    let ov = overrides.as_ref().unwrap_or(&empty);
    let admin = is_admin();

    let mut results: Vec<OpResult> = Vec::new();
    let mut selected: Vec<(&TweakDef, RegData)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for id in &ids {
        if !seen.insert(id.clone()) {
            continue;
        }
        let Some(tweak) = state.tweak(id) else {
            results.push(failure(id, id, "Неизвестный твик".to_string(), "unknown"));
            continue;
        };
        match effective_value(tweak, ov) {
            Ok(target) => selected.push((tweak, target)),
            Err(err) => results.push(failure(&tweak.id, &tweak.key, err, "unknown")),
        }
    }

    if selected.is_empty() {
        let failed = results.len();
        let message = if failed > 0 {
            "Применять нечего: все выбранные твики отклонены".to_string()
        } else {
            "Твики не выбраны".to_string()
        };
        return ApplyReport {
            results,
            backup: None,
            applied: 0,
            failed,
            message,
            reboot_recommended: false,
        };
    }

    let mut entries: Vec<BackupEntry> = Vec::with_capacity(selected.len());
    for (tweak, _) in &selected {
        match registry::read_value(&tweak.registry_path, &tweak.value_name) {
            Ok(before) => entries.push(BackupEntry {
                tweak_id: tweak.id.clone(),
                key: tweak.key.clone(),
                registry_path: tweak.registry_path.clone(),
                value_name: tweak.value_name.clone(),
                requires_admin: tweak.requires_admin,
                existed: before.is_some(),
                before,
            }),
            Err(err) => {
                let message = format!(
                    "Применение отменено: не удалось снять резервную копию ({err})"
                );
                results.push(failure(&tweak.id, &tweak.key, message.clone(), "unknown"));
                return ApplyReport {
                    results,
                    backup: None,
                    applied: 0,
                    failed: 1,
                    message,
                    reboot_recommended: false,
                };
            }
        }
    }

    let backup_info = match backup::save_backup(&state.backup_dir, "apply", &state.version, entries) {
        Ok(info) => info,
        Err(err) => {
            let message = format!("Применение отменено: {err}");
            results.push(failure("", "", message.clone(), "unknown"));
            return ApplyReport {
                results,
                backup: None,
                applied: 0,
                failed: 1,
                message,
                reboot_recommended: false,
            };
        }
    };

    let mut applied_count = 0usize;
    let mut failed_count = 0usize;
    let mut reboot = false;

    for (tweak, target) in &selected {
        let outcome = if tweak.requires_admin && !admin {
            Err("Требуются права администратора — перезапустите приложение от имени администратора".to_string())
        } else {
            registry::write_value(&tweak.registry_path, &tweak.value_name, target)
        };
        let after = compute_state(tweak, target);
        match outcome {
            Ok(()) => {
                applied_count += 1;
                if tweak.reboot {
                    reboot = true;
                }
                results.push(OpResult {
                    id: tweak.id.clone(),
                    key: tweak.key.clone(),
                    ok: true,
                    message: format!("Применено: {}", target.display()),
                    state: after.state,
                });
            }
            Err(err) => {
                failed_count += 1;
                results.push(failure(&tweak.id, &tweak.key, friendly_error(&err), &after.state));
            }
        }
    }

    let message = if failed_count == 0 {
        if reboot {
            format!("Применено твиков: {applied_count}. Рекомендуется перезагрузка.")
        } else {
            format!("Применено твиков: {applied_count}.")
        }
    } else {
        format!("Применено: {applied_count}, ошибок: {failed_count}.")
    };

    backup::append_log(
        &state.data_dir,
        &format!(
            "apply ids={} applied={} failed={} backup={}",
            ids.join(","),
            applied_count,
            failed_count,
            backup_info.file
        ),
    );

    ApplyReport {
        results,
        backup: Some(backup_info),
        applied: applied_count,
        failed: failed_count,
        message,
        reboot_recommended: reboot,
    }
}

#[tauri::command]
pub fn revert_tweaks(state: State<'_, AppState>, ids: Vec<String>) -> ApplyReport {
    revert_tweaks_inner(&state, ids)
}

pub fn revert_tweaks_inner(state: &AppState, ids: Vec<String>) -> ApplyReport {
    let admin = is_admin();
    let mut results: Vec<OpResult> = Vec::new();
    let mut reverted = 0usize;
    let mut failed = 0usize;
    let mut skipped = 0usize;
    let mut reboot = false;
    let mut seen: HashSet<String> = HashSet::new();

    for id in &ids {
        if !seen.insert(id.clone()) {
            continue;
        }
        let Some(tweak) = state.tweak(id) else {
            failed += 1;
            results.push(failure(id, id, "Неизвестный твик".to_string(), "unknown"));
            continue;
        };

        if let Some((file, entry)) = backup::find_oldest_entry(&state.backup_dir, &tweak.id) {
            if tweak.requires_admin && !admin {
                failed += 1;
                results.push(failure(
                    &tweak.id,
                    &tweak.key,
                    "Требуются права администратора — перезапустите приложение от имени администратора".to_string(),
                    &state_string(tweak),
                ));
                continue;
            }
            let current = registry::read_value(&tweak.registry_path, &tweak.value_name).unwrap_or(None);
            let already_restored = match (&current, &entry.before) {
                (None, None) => true,
                (Some(a), Some(b)) => registry::same_value(a, b),
                _ => false,
            };
            if already_restored {
                skipped += 1;
                results.push(OpResult {
                    id: tweak.id.clone(),
                    key: tweak.key.clone(),
                    ok: true,
                    message: format!("Уже в исходном состоянии (бэкап {file})"),
                    state: state_string(tweak),
                });
                continue;
            }
            let outcome = match &entry.before {
                Some(value) => registry::write_value(&tweak.registry_path, &tweak.value_name, value),
                None => registry::delete_value(&tweak.registry_path, &tweak.value_name),
            };
            let after = state_string(tweak);
            match outcome {
                Ok(()) => {
                    reverted += 1;
                    if tweak.reboot {
                        reboot = true;
                    }
                    let message = match &entry.before {
                        Some(value) => format!(
                            "Восстановлено исходное значение {} (бэкап {file})",
                            value.display()
                        ),
                        None => format!("Значение удалено — как до применения (бэкап {file})"),
                    };
                    results.push(OpResult {
                        id: tweak.id.clone(),
                        key: tweak.key.clone(),
                        ok: true,
                        message,
                        state: after,
                    });
                }
                Err(err) => {
                    failed += 1;
                    results.push(failure(&tweak.id, &tweak.key, friendly_error(&err), &after));
                }
            }
            continue;
        }

        let target = manifest_target(tweak);
        let currently_applied = match &target {
            Some(t) => compute_state(tweak, t).state == "applied",
            None => false,
        };
        let after = state_string(tweak);

        if !currently_applied {
            skipped += 1;
            results.push(OpResult {
                id: tweak.id.clone(),
                key: tweak.key.clone(),
                ok: true,
                message: "Пропущено: твик не применялся этим приложением".to_string(),
                state: after,
            });
            continue;
        }

        let Some(default_data) = target.and_then(|_| default_value_data(tweak)) else {
            failed += 1;
            results.push(failure(
                &tweak.id,
                &tweak.key,
                "Откат недоступен: нет резервной копии и не задано значение по умолчанию".to_string(),
                &after,
            ));
            continue;
        };

        if tweak.requires_admin && !admin {
            failed += 1;
            results.push(failure(
                &tweak.id,
                &tweak.key,
                "Требуются права администратора — перезапустите приложение от имени администратора".to_string(),
                &after,
            ));
            continue;
        }

        match registry::write_value(&tweak.registry_path, &tweak.value_name, &default_data) {
            Ok(()) => {
                reverted += 1;
                if tweak.reboot {
                    reboot = true;
                }
                results.push(OpResult {
                    id: tweak.id.clone(),
                    key: tweak.key.clone(),
                    ok: true,
                    message: format!(
                        "Резервной копии нет — установлено значение по умолчанию {}",
                        default_data.display()
                    ),
                    state: state_string(tweak),
                });
            }
            Err(err) => {
                failed += 1;
                results.push(failure(&tweak.id, &tweak.key, friendly_error(&err), &state_string(tweak)));
            }
        }
    }

    let message = if reverted == 0 && failed == 0 {
        format!("Откатывать нечего: пропущено твиков — {skipped}.")
    } else if failed == 0 {
        format!("Откачено твиков: {reverted}.")
    } else {
        format!("Откачено: {reverted}, ошибок: {failed}.")
    };

    backup::append_log(
        &state.data_dir,
        &format!(
            "revert ids={} reverted={} failed={} skipped={}",
            ids.join(","),
            reverted,
            failed,
            skipped
        ),
    );

    ApplyReport {
        results,
        backup: None,
        applied: reverted,
        failed,
        message,
        reboot_recommended: reboot,
    }
}

fn default_value_data(tweak: &TweakDef) -> Option<RegData> {
    let raw = tweak.default_value.as_ref()?.trim();
    match tweak.value_type.as_str() {
        "dword" => raw.parse::<u32>().ok().map(RegData::Dword),
        "sz" => Some(RegData::Sz(raw.to_string())),
        _ => None,
    }
}

#[tauri::command]
pub fn list_backups(state: State<'_, AppState>) -> Vec<BackupInfo> {
    list_backups_inner(&state)
}

pub fn list_backups_inner(state: &AppState) -> Vec<BackupInfo> {
    backup::list_backups(&state.backup_dir)
}

#[tauri::command]
pub fn restore_backup(state: State<'_, AppState>, file: String) -> ApplyReport {
    restore_backup_inner(&state, file)
}

pub fn restore_backup_inner(state: &AppState, file: String) -> ApplyReport {
    let admin = is_admin();
    let backup_file = match backup::load_backup(&state.backup_dir, &file) {
        Ok(backup) => backup,
        Err(err) => {
            return ApplyReport {
                results: vec![failure("", "", err.clone(), "unknown")],
                backup: None,
                applied: 0,
                failed: 1,
                message: err,
                reboot_recommended: false,
            };
        }
    };

    if backup_file.entries.is_empty() {
        return empty_report(format!("Резервная копия {file} не содержит записей."));
    }

    let mut safety_entries: Vec<BackupEntry> = Vec::with_capacity(backup_file.entries.len());
    for entry in &backup_file.entries {
        let before = registry::read_value(&entry.registry_path, &entry.value_name).unwrap_or(None);
        safety_entries.push(BackupEntry {
            tweak_id: entry.tweak_id.clone(),
            key: entry.key.clone(),
            registry_path: entry.registry_path.clone(),
            value_name: entry.value_name.clone(),
            requires_admin: entry.requires_admin,
            existed: before.is_some(),
            before,
        });
    }
    let safety = backup::save_backup(&state.backup_dir, "restore", &state.version, safety_entries).ok();

    let mut results: Vec<OpResult> = Vec::new();
    let mut restored = 0usize;
    let mut failed = 0usize;
    let mut reboot = false;

    for entry in &backup_file.entries {
        let tweak = state.tweak(&entry.tweak_id);
        let after = tweak.map(state_string).unwrap_or_else(|| "unknown".to_string());
        if entry.requires_admin && !admin {
            failed += 1;
            results.push(failure(
                &entry.tweak_id,
                &entry.key,
                "Требуются права администратора — перезапустите приложение от имени администратора".to_string(),
                &after,
            ));
            continue;
        }
        let outcome = match &entry.before {
            Some(value) => registry::write_value(&entry.registry_path, &entry.value_name, value),
            None => registry::delete_value(&entry.registry_path, &entry.value_name),
        };
        match outcome {
            Ok(()) => {
                restored += 1;
                if tweak.map(|t| t.reboot).unwrap_or(false) {
                    reboot = true;
                }
                let message = match &entry.before {
                    Some(value) => format!("Восстановлено значение {}", value.display()),
                    None => "Значение удалено — отсутствовало в резервной копии".to_string(),
                };
                results.push(OpResult {
                    id: entry.tweak_id.clone(),
                    key: entry.key.clone(),
                    ok: true,
                    message,
                    state: tweak.map(state_string).unwrap_or_else(|| "unknown".to_string()),
                });
            }
            Err(err) => {
                failed += 1;
                results.push(failure(&entry.tweak_id, &entry.key, friendly_error(&err), &after));
            }
        }
    }

    let message = if failed == 0 {
        format!("Резервная копия {file} восстановлена: {restored} значений.")
    } else {
        format!("Восстановлено: {restored}, ошибок: {failed}.")
    };
    backup::append_log(
        &state.data_dir,
        &format!("restore file={file} restored={restored} failed={failed}"),
    );

    ApplyReport {
        results,
        backup: safety,
        applied: restored,
        failed,
        message,
        reboot_recommended: reboot,
    }
}

#[tauri::command]
pub fn relaunch_as_admin(app: tauri::AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe()
        .map_err(|err| format!("Не удалось определить путь к приложению: {err}"))?;
    shell_execute_runas(&exe)?;
    app.exit(0);
    Ok(())
}

#[cfg(windows)]
fn shell_execute_runas(exe: &std::path::Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let verb: Vec<u16> = "runas\0".encode_utf16().collect();
    let file: Vec<u16> = exe.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize > 32 {
        Ok(())
    } else {
        Err(format!(
            "Запуск от имени администратора отклонён (код {}).",
            result as isize
        ))
    }
}

#[cfg(not(windows))]
fn shell_execute_runas(_exe: &std::path::Path) -> Result<(), String> {
    Err("Перезапуск от имени администратора поддерживается только в Windows.".to_string())
}

#[tauri::command]
pub fn open_registry_key(path: String) -> Result<(), String> {
    let full = registry::full_key_name(&path)?;
    let _ = registry::write_value(
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Applets\\Regedit",
        "LastKey",
        &RegData::Sz(full),
    );
    std::process::Command::new("regedit.exe")
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("Не удалось запустить редактор реестра: {err}"))
}
