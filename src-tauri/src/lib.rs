mod backup;
mod commands;
mod manifest;
mod model;
mod registry;

use std::path::PathBuf;

use tauri::Manager;

use crate::commands::AppState;

pub fn run() {
    let catalog = manifest::into_catalog_data(manifest::load());

    tauri::Builder::default()
        .setup(move |app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            let backup_dir = data_dir.join("backups");
            let _ = std::fs::create_dir_all(&backup_dir);
            let version = app.package_info().version.to_string();
            app.manage(AppState {
                catalog,
                backup_dir,
                data_dir,
                version,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_catalog,
            commands::get_statuses,
            commands::apply_tweaks,
            commands::revert_tweaks,
            commands::list_backups,
            commands::restore_backup,
            commands::relaunch_as_admin,
            commands::open_registry_key
        ])
        .run(tauri::generate_context!())
        .expect("ошибка запуска Mouse Optimizer");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    use crate::backup::{self, BackupEntry};
    use crate::model::TweakDef;
    use crate::registry::{self, RegData};

    fn manifest() -> manifest::Manifest {
        manifest::load()
    }

    fn unique_test_key(tag: &str) -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        format!("HKCU\\Software\\MouseOptimizerTest\\{tag}-{nanos}")
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("mouse-optimizer-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cleanup_test_key(path: &str) {
        let p = registry::parse_path(path).unwrap();
        let root = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        let _ = root.delete_subkey_all(&p.subkey);
        if let Some(parent) = p.subkey.rsplit_once('\\').map(|(parent, _)| parent) {
            let _ = root.delete_subkey_all(parent);
        }
    }

    fn dword_tweak(path: &str, value: &str) -> TweakDef {
        TweakDef {
            id: "test_dword".to_string(),
            category_id: "main".to_string(),
            key: "TestDword".to_string(),
            value_name: "TestDword".to_string(),
            registry_path: path.to_string(),
            value_type: "dword".to_string(),
            value: value.to_string(),
            default_value: Some("0".to_string()),
            min: Some(0),
            max: Some(100),
            recommended: None,
            description: String::new(),
            effect: String::new(),
            reboot: false,
            requires_admin: false,
        }
    }

    #[test]
    fn manifest_has_all_tweaks() {
        let data = manifest();
        assert_eq!(data.categories.len(), 6);
        assert_eq!(data.tweaks.len(), 29);

        let mut ids = std::collections::HashSet::new();
        for tweak in &data.tweaks {
            assert!(ids.insert(tweak.id.clone()), "дубликат id {}", tweak.id);
            assert!(registry::parse_path(&tweak.registry_path).is_ok());
            assert!(!tweak.description.is_empty());
            assert!(!tweak.effect.is_empty());
        }
        for category in &data.categories {
            assert!(data.tweaks.iter().any(|t| t.category_id == category.id));
        }

        let admin_count = data.tweaks.iter().filter(|t| t.requires_admin).count();
        assert_eq!(admin_count, 13);
        let hkcu_count = data.tweaks.iter().filter(|t| !t.requires_admin).count();
        assert_eq!(hkcu_count, 16);
    }

    #[test]
    fn manifest_parsing_rejects_broken_data() {
        let broken = r#"{"categories":[],"tweaks":[{"id":"a","categoryId":"missing","key":"A","valueName":"A","registryPath":"HKCU\\Test","valueType":"dword","value":"1","defaultValue":null,"min":null,"max":null,"recommended":null,"description":"","effect":"","reboot":false}]}"#;
        assert!(manifest::parse(broken).is_err());
    }

    #[test]
    fn manifest_tweaks_have_matching_override_ranges() {
        let data = manifest();
        let spinner_ids: Vec<&str> = data
            .tweaks
            .iter()
            .filter(|t| t.min.is_some() || t.max.is_some())
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(spinner_ids, vec!["cursor_update_interval", "mouse_data_queue_size"]);
        for tweak in &data.tweaks {
            let target = commands::effective_value(tweak, &HashMap::new());
            assert!(target.is_ok(), "{}: {:?}", tweak.id, target);
        }
    }

    #[test]
    fn parse_registry_paths() {
        let p = registry::parse_path("HKLM\\SYSTEM\\CurrentControlSet\\Services\\mouclass\\Parameters").unwrap();
        assert_eq!(p.hive, "HKLM");
        assert_eq!(p.subkey, "SYSTEM\\CurrentControlSet\\Services\\mouclass\\Parameters");
        assert!(registry::requires_admin("HKLM\\SOFTWARE\\X"));
        assert!(!registry::requires_admin("HKCU\\Control Panel\\Mouse"));
        assert!(registry::parse_path("HKCR\\X").is_err());
        assert!(registry::parse_path("HKCU\\").is_err());
        assert_eq!(
            registry::full_key_name("HKCU\\Control Panel\\Mouse").unwrap(),
            "HKEY_CURRENT_USER\\Control Panel\\Mouse"
        );
    }

    #[test]
    fn reg_data_roundtrip_through_encoding() {
        let values = vec![
            RegData::Dword(31),
            RegData::Qword(0x1122334455667788),
            RegData::Sz("No".to_string()),
            RegData::Sz("000000000000000000000000000000000000000000000000".to_string()),
            RegData::ExpandSz("%SystemRoot%\\test".to_string()),
            RegData::MultiSz(vec!["one".to_string(), "two".to_string()]),
            RegData::Binary(vec![0, 1, 2, 255]),
        ];
        for value in values {
            let raw = registry::encode(&value);
            let decoded = registry::decode(&raw).unwrap();
            assert_eq!(decoded, value);
        }
    }

    #[test]
    fn matches_target_handles_types_and_case() {
        assert!(registry::matches_target(&RegData::Dword(0), &RegData::Dword(0)));
        assert!(!registry::matches_target(&RegData::Dword(0), &RegData::Dword(1)));
        assert!(registry::matches_target(&RegData::Sz("No".into()), &RegData::Sz("no".into())));
        assert!(!registry::matches_target(&RegData::Sz("10".into()), &RegData::Dword(10)));
    }

    #[test]
    fn registry_write_read_delete_on_test_key() {
        let key = unique_test_key("crud");
        assert!(registry::read_value(&key, "TestDword").unwrap().is_none());
        assert!(!registry::key_exists(&key));

        registry::write_value(&key, "TestDword", &RegData::Dword(42)).unwrap();
        assert_eq!(
            registry::read_value(&key, "TestDword").unwrap(),
            Some(RegData::Dword(42))
        );

        let target = dword_tweak(&key, "42");
        let state = commands::compute_state(&target, &RegData::Dword(42));
        assert_eq!(state.state, "applied");

        registry::delete_value(&key, "TestDword").unwrap();
        assert!(registry::read_value(&key, "TestDword").unwrap().is_none());
        registry::delete_value(&key, "TestDword").unwrap();
        cleanup_test_key(&key);
    }

    #[test]
    fn apply_and_revert_roundtrip_with_backup() {
        let key = unique_test_key("roundtrip");
        let backup_dir = temp_dir("backups");
        let target = dword_tweak(&key, "42");

        let mut entries = Vec::new();
        entries.push(BackupEntry {
            tweak_id: target.id.clone(),
            key: target.key.clone(),
            registry_path: target.registry_path.clone(),
            value_name: target.value_name.clone(),
            requires_admin: false,
            existed: false,
            before: None,
        });
        let info = backup::save_backup(&backup_dir, "apply", "test", entries).unwrap();

        registry::write_value(&key, "TestDword", &RegData::Dword(42)).unwrap();
        assert_eq!(
            registry::read_value(&key, "TestDword").unwrap(),
            Some(RegData::Dword(42))
        );

        let listed = backup::list_backups(&backup_dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].file, info.file);
        assert_eq!(listed[0].trigger, "apply");

        let (file, entry) = backup::find_oldest_entry(&backup_dir, "test_dword").unwrap();
        assert_eq!(file, info.file);
        assert!(!entry.existed);
        match &entry.before {
            Some(v) => registry::write_value(&target.registry_path, &target.value_name, v).unwrap(),
            None => registry::delete_value(&target.registry_path, &target.value_name).unwrap(),
        }
        assert!(registry::read_value(&key, "TestDword").unwrap().is_none());

        let loaded = backup::load_backup(&backup_dir, &info.file).unwrap();
        assert_eq!(loaded.entries.len(), 1);
        assert_eq!(loaded.schema, backup::BACKUP_SCHEMA);

        cleanup_test_key(&key);
        let _ = fs::remove_dir_all(&backup_dir);
    }

    #[test]
    fn backup_restores_existing_value_and_rejects_unsafe_names() {
        let key = unique_test_key("existing");
        let backup_dir = temp_dir("existing");
        let target = dword_tweak(&key, "42");

        registry::write_value(&key, "TestDword", &RegData::Dword(7)).unwrap();
        let original = registry::read_value(&key, "TestDword").unwrap();
        assert_eq!(original, Some(RegData::Dword(7)));

        let info = backup::save_backup(
            &backup_dir,
            "apply",
            "test",
            vec![BackupEntry {
                tweak_id: target.id.clone(),
                key: target.key.clone(),
                registry_path: target.registry_path.clone(),
                value_name: target.value_name.clone(),
                requires_admin: false,
                existed: true,
                before: original.clone(),
            }],
        )
        .unwrap();

        registry::write_value(&key, "TestDword", &RegData::Dword(42)).unwrap();
        let (_, entry) = backup::find_oldest_entry(&backup_dir, "test_dword").unwrap();
        registry::write_value(&target.registry_path, &target.value_name, entry.before.as_ref().unwrap()).unwrap();
        assert_eq!(registry::read_value(&key, "TestDword").unwrap(), Some(RegData::Dword(7)));

        assert!(backup::is_safe_backup_name(&info.file));
        assert!(!backup::is_safe_backup_name("../backup-evil.json"));
        assert!(!backup::is_safe_backup_name("backup-evil.json/../../x.json"));
        assert!(!backup::is_safe_backup_name("other.json"));
        assert!(backup::load_backup(&backup_dir, "../evil.json").is_err());

        cleanup_test_key(&key);
        let _ = fs::remove_dir_all(&backup_dir);
    }

    #[test]
    fn oldest_backup_wins_for_revert() {
        let backup_dir = temp_dir("oldest");
        let make = |name: &str, before: Option<RegData>, created_at: &str| {
            fs::write(
                backup_dir.join(name),
                serde_json::to_string_pretty(&serde_json::json!({
                    "schema": 1,
                    "createdAt": created_at,
                    "appVersion": "test",
                    "trigger": "apply",
                    "entries": [{
                        "tweakId": "test_dword",
                        "key": "TestDword",
                        "registryPath": "HKCU\\Software\\MouseOptimizerTest\\x",
                        "valueName": "TestDword",
                        "requiresAdmin": false,
                        "existed": before.is_some(),
                        "before": before
                    }]
                }))
                .unwrap(),
            )
            .unwrap();
        };
        make("backup-2026-01-01_10-00-00.json", Some(RegData::Dword(5)), "2026-01-01T10:00:00+05:00");
        make("backup-2026-01-02_10-00-00.json", Some(RegData::Dword(42)), "2026-01-02T10:00:00+05:00");

        let (file, entry) = backup::find_oldest_entry(&backup_dir, "test_dword").unwrap();
        assert_eq!(file, "backup-2026-01-01_10-00-00.json");
        assert_eq!(entry.before, Some(RegData::Dword(5)));
        assert_eq!(backup::list_backups(&backup_dir)[0].file, "backup-2026-01-02_10-00-00.json");

        let _ = fs::remove_dir_all(&backup_dir);
    }

    #[test]
    fn reg_file_export_is_valid() {
        let entries = vec![
            BackupEntry {
                tweak_id: "mouse_speed".into(),
                key: "MouseSpeed".into(),
                registry_path: "HKCU\\Control Panel\\Mouse".into(),
                value_name: "MouseSpeed".into(),
                requires_admin: false,
                existed: true,
                before: Some(RegData::Sz("1".into())),
            },
            BackupEntry {
                tweak_id: "thread_priority".into(),
                key: "ThreadPriority".into(),
                registry_path: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\mouclass\\Parameters".into(),
                value_name: "ThreadPriority".into(),
                requires_admin: true,
                existed: false,
                before: None,
            },
        ];
        let text = backup::build_reg_file(&entries);
        assert!(text.starts_with("Windows Registry Editor Version 5.00"));
        assert!(text.contains("[HKEY_CURRENT_USER\\Control Panel\\Mouse]"));
        assert!(text.contains("\"MouseSpeed\"=\"1\""));
        assert!(!text.contains("ThreadPriority"));
    }

    fn test_state(tweaks: Vec<TweakDef>, tag: &str) -> (AppState, PathBuf) {
        let catalog = manifest::into_catalog_data(manifest::Manifest {
            categories: Vec::new(),
            tweaks,
        });
        let dir = temp_dir(tag);
        let backup_dir = dir.join("backups");
        let state = AppState {
            catalog,
            backup_dir,
            data_dir: dir.clone(),
            version: "test".to_string(),
        };
        (state, dir)
    }

    #[test]
    fn full_apply_revert_restore_cycle_on_test_key() {
        let key = unique_test_key("cycle");
        let tweak = dword_tweak(&key, "42");
        let (state, dir) = test_state(vec![tweak], "cycle");

        let statuses = commands::compute_statuses(&state, None);
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0].state, "not_found");

        let report = commands::apply_tweaks_inner(&state, vec!["test_dword".to_string()], None);
        assert_eq!(report.applied, 1);
        assert_eq!(report.failed, 0);
        assert!(report.backup.is_some());
        assert_eq!(
            registry::read_value(&key, "TestDword").unwrap(),
            Some(RegData::Dword(42))
        );
        assert_eq!(commands::compute_statuses(&state, None)[0].state, "applied");

        let backups = commands::list_backups_inner(&state);
        assert_eq!(backups.len(), 1);
        let first_backup = backups[0].file.clone();

        let mut overrides = HashMap::new();
        overrides.insert("test_dword".to_string(), "24".to_string());
        let report =
            commands::apply_tweaks_inner(&state, vec!["test_dword".to_string()], Some(overrides.clone()));
        assert_eq!(report.applied, 1);
        assert_eq!(
            registry::read_value(&key, "TestDword").unwrap(),
            Some(RegData::Dword(24))
        );
        assert_eq!(commands::compute_statuses(&state, Some(&overrides))[0].state, "applied");
        assert_eq!(commands::compute_statuses(&state, None)[0].state, "default");
        assert_eq!(commands::list_backups_inner(&state).len(), 2);

        let mut bad = HashMap::new();
        bad.insert("test_dword".to_string(), "1000".to_string());
        let report =
            commands::apply_tweaks_inner(&state, vec!["test_dword".to_string()], Some(bad));
        assert_eq!(report.applied, 0);
        assert_eq!(report.failed, 1);
        assert!(report.backup.is_none());
        assert_eq!(
            registry::read_value(&key, "TestDword").unwrap(),
            Some(RegData::Dword(24))
        );

        let report = commands::revert_tweaks_inner(&state, vec!["test_dword".to_string()]);
        assert_eq!(report.applied, 1);
        assert_eq!(report.failed, 0);
        assert!(registry::read_value(&key, "TestDword").unwrap().is_none());
        assert_eq!(commands::compute_statuses(&state, None)[0].state, "not_found");

        let report = commands::revert_tweaks_inner(&state, vec!["test_dword".to_string()]);
        assert_eq!(report.applied, 0);
        assert_eq!(report.failed, 0);
        assert!(report.results[0].message.contains("исходном состоянии"));

        let report = commands::restore_backup_inner(&state, first_backup.clone());
        assert_eq!(report.failed, 0);
        assert!(registry::read_value(&key, "TestDword").unwrap().is_none());

        let second_backup = commands::list_backups_inner(&state)
            .into_iter()
            .find(|b| b.trigger == "apply" && b.file != first_backup)
            .expect("второй бэкап должен существовать");
        let report = commands::restore_backup_inner(&state, second_backup.file.clone());
        assert_eq!(report.failed, 0);
        assert_eq!(
            registry::read_value(&key, "TestDword").unwrap(),
            Some(RegData::Dword(42))
        );

        assert!(commands::restore_backup_inner(&state, "../evil.json".to_string()).failed > 0);
        assert!(commands::restore_backup_inner(&state, "backup-1999-01-01_00-00-00.json".to_string()).failed > 0);
        assert!(commands::apply_tweaks_inner(&state, vec!["nope".to_string()], None).failed == 1);
        assert_eq!(commands::apply_tweaks_inner(&state, vec![], None).applied, 0);

        cleanup_test_key(&key);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn effective_value_validates_override_range() {
        let data = manifest();
        let queue = data.tweaks.iter().find(|t| t.id == "mouse_data_queue_size").unwrap();
        let mut overrides = HashMap::new();
        overrides.insert("mouse_data_queue_size".to_string(), "24".to_string());
        assert_eq!(commands::effective_value(queue, &overrides).unwrap(), RegData::Dword(24));

        overrides.insert("mouse_data_queue_size".to_string(), "4".to_string());
        assert!(commands::effective_value(queue, &overrides).is_err());
        overrides.insert("mouse_data_queue_size".to_string(), "abc".to_string());
        assert!(commands::effective_value(queue, &overrides).is_err());
    }
}
