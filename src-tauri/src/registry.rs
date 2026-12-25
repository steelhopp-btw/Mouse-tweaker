use std::io;

use serde::{Deserialize, Serialize};
use winreg::enums::*;
use winreg::{RegKey, RegValue};

pub const HKCU: &str = "HKCU";
pub const HKLM: &str = "HKLM";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum RegData {
    Dword(u32),
    Qword(u64),
    Sz(String),
    ExpandSz(String),
    MultiSz(Vec<String>),
    Binary(Vec<u8>),
}

impl RegData {
    pub fn display(&self) -> String {
        match self {
            RegData::Dword(v) => v.to_string(),
            RegData::Qword(v) => v.to_string(),
            RegData::Sz(s) | RegData::ExpandSz(s) => s.clone(),
            RegData::MultiSz(items) => items.join(" | "),
            RegData::Binary(bytes) => bytes.iter().map(|b| format!("{b:02x}")).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RegPath {
    pub hive: String,
    pub subkey: String,
}

pub fn parse_path(path: &str) -> Result<RegPath, String> {
    let trimmed = path.trim();
    let upper = trimmed.to_ascii_uppercase();
    for (prefix, hive) in [("HKLM\\", HKLM), ("HKCU\\", HKCU)] {
        if upper.starts_with(prefix) {
            let subkey = trimmed[prefix.len()..].trim_matches('\\').to_string();
            if subkey.is_empty() {
                return Err(format!("Пустой путь реестра: {path}"));
            }
            return Ok(RegPath {
                hive: hive.to_string(),
                subkey,
            });
        }
    }
    Err(format!("Неподдерживаемый путь реестра: {path}"))
}

pub fn requires_admin(path: &str) -> bool {
    path.trim().to_ascii_uppercase().starts_with("HKLM\\")
}

pub fn full_key_name(path: &str) -> Result<String, String> {
    let p = parse_path(path)?;
    let root = match p.hive.as_str() {
        HKCU => "HKEY_CURRENT_USER",
        HKLM => "HKEY_LOCAL_MACHINE",
        other => return Err(format!("Неизвестная ветвь реестра: {other}")),
    };
    Ok(format!("{root}\\{}", p.subkey))
}

fn hive_root(hive: &str) -> Result<RegKey, String> {
    match hive {
        HKCU => Ok(RegKey::predef(HKEY_CURRENT_USER)),
        HKLM => Ok(RegKey::predef(HKEY_LOCAL_MACHINE)),
        other => Err(format!("Неизвестная ветвь реестра: {other}")),
    }
}

fn bytes_to_u32(bytes: &[u8]) -> Result<u32, String> {
    let arr: [u8; 4] = bytes
        .get(..4)
        .ok_or_else(|| "Повреждённое значение REG_DWORD".to_string())?
        .try_into()
        .map_err(|_| "Повреждённое значение REG_DWORD".to_string())?;
    Ok(u32::from_le_bytes(arr))
}

fn bytes_to_u64(bytes: &[u8]) -> Result<u64, String> {
    let arr: [u8; 8] = bytes
        .get(..8)
        .ok_or_else(|| "Повреждённое значение REG_QWORD".to_string())?
        .try_into()
        .map_err(|_| "Повреждённое значение REG_QWORD".to_string())?;
    Ok(u64::from_le_bytes(arr))
}

fn units_from_bytes(bytes: &[u8]) -> Vec<u16> {
    bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect()
}

fn single_string_from_bytes(bytes: &[u8]) -> String {
    let mut units = units_from_bytes(bytes);
    while units.last() == Some(&0) {
        units.pop();
    }
    String::from_utf16_lossy(&units)
}

fn multi_string_from_bytes(bytes: &[u8]) -> Vec<String> {
    let units = units_from_bytes(bytes);
    let mut items = Vec::new();
    let mut current: Vec<u16> = Vec::new();
    for unit in units {
        if unit == 0 {
            if current.is_empty() {
                break;
            }
            items.push(String::from_utf16_lossy(&current));
            current.clear();
        } else {
            current.push(unit);
        }
    }
    if !current.is_empty() {
        items.push(String::from_utf16_lossy(&current));
    }
    items
}

fn string_to_units(value: &str, terminated: bool) -> Vec<u16> {
    let mut units: Vec<u16> = value.encode_utf16().collect();
    if terminated {
        units.push(0);
    }
    units
}

fn units_to_bytes(units: &[u16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(units.len() * 2);
    for unit in units {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

pub fn decode(raw: &RegValue) -> Result<RegData, String> {
    match &raw.vtype {
        REG_DWORD => Ok(RegData::Dword(bytes_to_u32(&raw.bytes)?)),
        REG_QWORD => Ok(RegData::Qword(bytes_to_u64(&raw.bytes)?)),
        REG_SZ => Ok(RegData::Sz(single_string_from_bytes(&raw.bytes))),
        REG_EXPAND_SZ => Ok(RegData::ExpandSz(single_string_from_bytes(&raw.bytes))),
        REG_MULTI_SZ => Ok(RegData::MultiSz(multi_string_from_bytes(&raw.bytes))),
        REG_BINARY => Ok(RegData::Binary(raw.bytes.to_vec())),
        other => Err(format!("Неподдерживаемый тип значения реестра: {other:?}")),
    }
}

pub fn encode(data: &RegData) -> RegValue<'static> {
    match data {
        RegData::Dword(v) => RegValue {
            bytes: v.to_le_bytes().to_vec().into(),
            vtype: REG_DWORD,
        },
        RegData::Qword(v) => RegValue {
            bytes: v.to_le_bytes().to_vec().into(),
            vtype: REG_QWORD,
        },
        RegData::Sz(s) => RegValue {
            bytes: units_to_bytes(&string_to_units(s, true)).into(),
            vtype: REG_SZ,
        },
        RegData::ExpandSz(s) => RegValue {
            bytes: units_to_bytes(&string_to_units(s, true)).into(),
            vtype: REG_EXPAND_SZ,
        },
        RegData::MultiSz(items) => {
            let mut units: Vec<u16> = Vec::new();
            for item in items {
                units.extend(item.encode_utf16());
                units.push(0);
            }
            units.push(0);
            RegValue {
                bytes: units_to_bytes(&units).into(),
                vtype: REG_MULTI_SZ,
            }
        }
        RegData::Binary(bytes) => RegValue {
            bytes: bytes.clone().into(),
            vtype: REG_BINARY,
        },
    }
}

pub fn read_value(path: &str, name: &str) -> Result<Option<RegData>, String> {
    let p = parse_path(path)?;
    let root = hive_root(&p.hive)?;
    let key = match root.open_subkey_with_flags(&p.subkey, KEY_READ) {
        Ok(key) => key,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Не удалось открыть ключ {path}: {err}")),
    };
    match key.get_raw_value(name) {
        Ok(raw) => decode(&raw).map(Some),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("Не удалось прочитать значение {name}: {err}")),
    }
}

pub fn key_exists(path: &str) -> bool {
    let Ok(p) = parse_path(path) else {
        return false;
    };
    let Ok(root) = hive_root(&p.hive) else {
        return false;
    };
    root.open_subkey_with_flags(&p.subkey, KEY_READ).is_ok()
}

pub fn write_value(path: &str, name: &str, data: &RegData) -> Result<(), String> {
    let p = parse_path(path)?;
    let root = hive_root(&p.hive)?;
    let key = root
        .create_subkey_with_flags(&p.subkey, KEY_READ | KEY_SET_VALUE)
        .map(|(key, _)| key)
        .map_err(|err| format!("Не удалось открыть ключ {path} для записи: {err}"))?;
    let raw = encode(data);
    key.set_raw_value(name, &raw)
        .map_err(|err| format!("Не удалось записать значение {name}: {err}"))
}

pub fn delete_value(path: &str, name: &str) -> Result<(), String> {
    let p = parse_path(path)?;
    let root = hive_root(&p.hive)?;
    let key = match root.open_subkey_with_flags(&p.subkey, KEY_SET_VALUE) {
        Ok(key) => key,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(format!("Не удалось открыть ключ {path} для удаления значения: {err}")),
    };
    match key.delete_value(name) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("Не удалось удалить значение {name}: {err}")),
    }
}

pub fn matches_target(actual: &RegData, target: &RegData) -> bool {
    match (actual, target) {
        (RegData::Dword(a), RegData::Dword(t)) => a == t,
        (RegData::Sz(a), RegData::Sz(t)) => a.eq_ignore_ascii_case(t),
        _ => false,
    }
}

pub fn same_value(a: &RegData, b: &RegData) -> bool {
    match (a, b) {
        (RegData::Dword(x), RegData::Dword(y)) => x == y,
        (RegData::Qword(x), RegData::Qword(y)) => x == y,
        (RegData::Sz(x), RegData::Sz(y)) => x == y,
        (RegData::ExpandSz(x), RegData::ExpandSz(y)) => x == y,
        (RegData::MultiSz(x), RegData::MultiSz(y)) => x == y,
        (RegData::Binary(x), RegData::Binary(y)) => x == y,
        _ => false,
    }
}
