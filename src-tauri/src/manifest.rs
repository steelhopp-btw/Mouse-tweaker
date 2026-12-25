use std::collections::HashMap;

use crate::model::{CategoryDef, TweakDef, TweakManifestFile};
use crate::registry;

pub const MANIFEST_JSON: &str = include_str!("../resources/tweaks.json");

pub struct Manifest {
    pub categories: Vec<CategoryDef>,
    pub tweaks: Vec<TweakDef>,
}

pub struct CatalogData {
    pub categories: Vec<CategoryDef>,
    pub tweaks: Vec<TweakDef>,
    pub index: HashMap<String, usize>,
    pub admin_tweak_count: usize,
}

pub fn parse(json: &str) -> Result<Manifest, String> {
    let mut file: TweakManifestFile =
        serde_json::from_str(json).map_err(|e| format!("Некорректный манифест твиков: {e}"))?;

    let category_ids: std::collections::HashSet<&str> =
        file.categories.iter().map(|c| c.id.as_str()).collect();
    if category_ids.len() != file.categories.len() {
        return Err("В манифесте повторяются идентификаторы категорий".to_string());
    }

    let mut seen = std::collections::HashSet::new();
    for tweak in &mut file.tweaks {
        if !seen.insert(tweak.id.clone()) {
            return Err(format!("В манифесте повторяется идентификатор твика: {}", tweak.id));
        }
        if !category_ids.contains(tweak.category_id.as_str()) {
            return Err(format!(
                "Твик {} ссылается на неизвестную категорию {}",
                tweak.id, tweak.category_id
            ));
        }
        if !matches!(tweak.value_type.as_str(), "dword" | "sz") {
            return Err(format!(
                "Твик {} имеет неподдерживаемый тип значения: {}",
                tweak.id, tweak.value_type
            ));
        }
        registry::parse_path(&tweak.registry_path)
            .map_err(|e| format!("Твик {}: {e}", tweak.id))?;
        tweak.requires_admin = registry::requires_admin(&tweak.registry_path);
    }

    Ok(Manifest {
        categories: file.categories,
        tweaks: file.tweaks,
    })
}

pub fn load() -> Manifest {
    parse(MANIFEST_JSON).expect("resources/tweaks.json должен быть корректным манифестом")
}

pub fn into_catalog_data(manifest: Manifest) -> CatalogData {
    let mut index = HashMap::with_capacity(manifest.tweaks.len());
    for (i, tweak) in manifest.tweaks.iter().enumerate() {
        index.insert(tweak.id.clone(), i);
    }
    let admin_tweak_count = manifest.tweaks.iter().filter(|t| t.requires_admin).count();
    CatalogData {
        categories: manifest.categories,
        tweaks: manifest.tweaks,
        index,
        admin_tweak_count,
    }
}
