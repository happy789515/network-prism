use crate::models::{LocalDirListingDto, LocalDriveDto, RemoteFileEntryDto};
use prism_core::transfer::{
    compute_fs_parent_path, default_user_home_dir, display_clean_path, lexical_normalize,
    metadata_to_entry_dto, sort_remote_entries, validate_single_entry_name,
};
use std::path::{Component, Path, PathBuf};

fn resolve_shortcut_base_dir(home: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            let pb = PathBuf::from(profile);
            if pb.is_dir() {
                return pb;
            }
        }
    }
    if let Some(env_home) = std::env::var_os("HOME") {
        let pb = PathBuf::from(env_home);
        if pb.is_dir() {
            return pb;
        }
    }
    home.to_path_buf()
}

fn normalize_local_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("로컬 경로가 비어 있습니다.".to_string());
    }
    if trimmed.contains('\0') {
        return Err("경로에 NUL 문자를 포함할 수 없습니다.".to_string());
    }

    let clean = display_clean_path(Path::new(trimmed));
    let expanded = if clean == "~" {
        default_user_home_dir()
    } else if let Some(rest) = clean.strip_prefix("~/").or_else(|| clean.strip_prefix("~\\")) {
        default_user_home_dir().join(rest)
    } else {
        #[cfg(windows)]
        let adjusted = {
            let bytes = clean.as_bytes();
            if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
                format!("{}:\\", (bytes[0] as char).to_ascii_uppercase())
            } else {
                clean
            }
        };
        #[cfg(not(windows))]
        let adjusted = clean;
        PathBuf::from(adjusted)
    };

    let normalized = lexical_normalize(&expanded);
    let resolved = if normalized.is_absolute()
        && normalized
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        std::fs::canonicalize(&normalized)
            .map(|p| PathBuf::from(display_clean_path(&p)))
            .unwrap_or(normalized)
    } else {
        normalized
    };

    Ok(PathBuf::from(display_clean_path(&resolved)))
}

fn is_same_local_path(a: &Path, b: &Path) -> bool {
    let norm_a = lexical_normalize(&PathBuf::from(display_clean_path(a)));
    let norm_b = lexical_normalize(&PathBuf::from(display_clean_path(b)));
    if norm_a == norm_b {
        return true;
    }
    #[cfg(windows)]
    {
        if display_clean_path(&norm_a).eq_ignore_ascii_case(&display_clean_path(&norm_b)) {
            return true;
        }
    }
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(&norm_a), std::fs::canonicalize(&norm_b)) {
        let ca_clean = display_clean_path(&ca);
        let cb_clean = display_clean_path(&cb);
        #[cfg(windows)]
        return ca_clean.eq_ignore_ascii_case(&cb_clean);
        #[cfg(not(windows))]
        return ca_clean == cb_clean;
    }
    false
}

fn read_entry_metadata(path: &Path) -> Result<std::fs::Metadata, std::io::Error> {
    std::fs::metadata(path).or_else(|_| std::fs::symlink_metadata(path))
}

/// Lists OS drives and standard user directory shortcuts using metadata-only checks (Rule 3).
pub fn list_local_drives_and_shortcuts() -> Vec<LocalDriveDto> {
    let mut drives = Vec::new();
    let home = default_user_home_dir();
    drives.push(LocalDriveDto {
        label: "Home".to_string(),
        path: display_clean_path(&home),
        kind: "home".to_string(),
    });

    let shortcut_base = resolve_shortcut_base_dir(&home);
    for (folder_name, label, kind) in [
        ("Downloads", "Downloads", "downloads"),
        ("Desktop", "Desktop", "desktop"),
        ("Documents", "Documents", "documents"),
    ] {
        let primary = shortcut_base.join(folder_name);
        let chosen = if primary.is_dir() {
            Some(primary)
        } else if shortcut_base != home {
            let fallback = home.join(folder_name);
            if fallback.is_dir() {
                Some(fallback)
            } else {
                None
            }
        } else {
            None
        };

        if let Some(dir_path) = chosen {
            drives.push(LocalDriveDto {
                label: label.to_string(),
                path: display_clean_path(&dir_path),
                kind: kind.to_string(),
            });
        }
    }

    #[cfg(windows)]
    {
        extern "system" {
            fn GetLogicalDrives() -> u32;
        }
        // SAFETY: GetLogicalDrives takes no pointers and returns a 26-bit drive presence mask.
        let mask = unsafe { GetLogicalDrives() };
        for idx in 0..26u32 {
            if (mask & (1u32 << idx)) != 0 {
                let letter = (b'A' + idx as u8) as char;
                let root = format!("{letter}:\\");
                if Path::new(&root).is_dir() {
                    drives.push(LocalDriveDto {
                        label: root.clone(),
                        path: root,
                        kind: "drive".to_string(),
                    });
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        drives.push(LocalDriveDto {
            label: "/".to_string(),
            path: "/".to_string(),
            kind: "drive".to_string(),
        });
    }

    drives
}

/// Lists a local directory using metadata-only inspection (never reads file contents, Rule 3).
pub fn list_local_dir(path: Option<&str>) -> Result<LocalDirListingDto, String> {
    let target = match path.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("~") => normalize_local_path(&display_clean_path(&default_user_home_dir()))?,
        Some(raw) => normalize_local_path(raw)?,
    };

    if !target.exists() {
        return Err(format!("로컬 경로를 찾을 수 없습니다: {}", target.display()));
    }
    if !target.is_dir() {
        return Err(format!("디렉터리가 아닙니다: {}", target.display()));
    }

    let read_dir = std::fs::read_dir(&target)
        .map_err(|e| format!("로컬 디렉터리 읽기 실패 ('{}'): {e}", target.display()))?;

    let mut entries = Vec::new();
    for item in read_dir {
        let Ok(entry) = item else {
            continue;
        };
        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }

        let meta = match std::fs::metadata(&entry_path) {
            Ok(m) => m,
            Err(_) => match entry.metadata() {
                Ok(m) => m,
                Err(_) => match std::fs::symlink_metadata(&entry_path) {
                    Ok(m) => m,
                    Err(_) => continue,
                },
            },
        };

        entries.push(metadata_to_entry_dto(&entry_path, name, &meta));
    }

    sort_remote_entries(&mut entries);

    Ok(LocalDirListingDto {
        current_path: display_clean_path(&target),
        parent_path: compute_fs_parent_path(&target, None),
        separator: if cfg!(windows) { "\\" } else { "/" }.to_string(),
        drives: list_local_drives_and_shortcuts(),
        entries,
    })
}

/// Creates a new subdirectory inside `parent_path`.
pub fn create_local_dir(parent_path: &str, name: &str) -> Result<RemoteFileEntryDto, String> {
    let parent = normalize_local_path(parent_path)?;
    if !parent.exists() || !parent.is_dir() {
        return Err(format!(
            "상위 로컬 디렉터리를 찾을 수 없습니다: {}",
            parent.display()
        ));
    }

    let clean_name = validate_single_entry_name(name)?;
    let target = parent.join(&clean_name);
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(format!("이미 존재하는 폴더 또는 파일입니다: {clean_name}"));
    }

    std::fs::create_dir(&target)
        .map_err(|e| format!("로컬 폴더 생성 실패 ('{}'): {e}", target.display()))?;

    let meta = read_entry_metadata(&target)
        .map_err(|e| format!("생성된 로컬 폴더 메타데이터 조회 실패: {e}"))?;
    Ok(metadata_to_entry_dto(&target, clean_name, &meta))
}

/// Renames a local file or directory inside its existing parent directory.
pub fn rename_local_entry(path: &str, new_name: &str) -> Result<RemoteFileEntryDto, String> {
    let source = normalize_local_path(path)?;
    if std::fs::symlink_metadata(&source).is_err() {
        return Err(format!("이름을 변경할 항목을 찾을 수 없습니다: {}", source.display()));
    }

    if source.parent().is_none() || is_same_local_path(&source, &default_user_home_dir()) {
        return Err("루트 드라이브 또는 사용자 홈 디렉터리의 이름은 변경할 수 없습니다.".to_string());
    }

    let clean_new_name = validate_single_entry_name(new_name)?;
    let parent = source
        .parent()
        .ok_or_else(|| "상위 디렉터리를 확인할 수 없습니다.".to_string())?;
    let source_name = source
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let target = parent.join(&clean_new_name);

    let is_same_exact_name = source_name == clean_new_name;
    #[cfg(windows)]
    let is_same_entry_case_only =
        !is_same_exact_name && source_name.eq_ignore_ascii_case(&clean_new_name);
    #[cfg(not(windows))]
    let is_same_entry_case_only = false;

    if !is_same_exact_name && !is_same_entry_case_only && std::fs::symlink_metadata(&target).is_ok()
    {
        return Err(format!(
            "대상 이름('{clean_new_name}')이 이미 존재합니다."
        ));
    }

    if !is_same_exact_name {
        std::fs::rename(&source, &target)
            .map_err(|e| format!("로컬 항목 이름 변경 실패 ('{}'): {e}", source.display()))?;
    }

    let meta = read_entry_metadata(&target)
        .map_err(|e| format!("변경된 로컬 항목 메타데이터 조회 실패: {e}"))?;
    Ok(metadata_to_entry_dto(&target, clean_new_name, &meta))
}

/// Deletes a local file or directory after verifying root/home safety guards.
pub fn delete_local_entry(path: &str) -> Result<(), String> {
    let target = normalize_local_path(path)?;

    if target.parent().is_none() {
        return Err("안전 보호: 파일시스템 루트는 삭제할 수 없습니다.".to_string());
    }
    if is_same_local_path(&target, &default_user_home_dir()) {
        return Err("안전 보호: 사용자 홈 디렉터리는 삭제할 수 없습니다.".to_string());
    }

    let meta = std::fs::symlink_metadata(&target)
        .map_err(|e| format!("삭제할 로컬 항목을 찾을 수 없습니다 ('{}'): {e}", target.display()))?;

    if meta.file_type().is_symlink() {
        if meta.is_dir() {
            std::fs::remove_dir(&target)
                .map_err(|e| format!("심볼릭 링크 디렉터리 삭제 실패: {e}"))?;
        } else {
            std::fs::remove_file(&target)
                .map_err(|e| format!("심볼릭 링크 파일 삭제 실패: {e}"))?;
        }
    } else if meta.is_dir() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| format!("로컬 폴더 삭제 실패 ('{}'): {e}", target.display()))?;
    } else {
        std::fs::remove_file(&target)
            .map_err(|e| format!("로컬 파일 삭제 실패 ('{}'): {e}", target.display()))?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::now_epoch_ms;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn make_temp_dir(tag: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "network-prism-local-fs-{tag}-{}-{}-{seq}",
            std::process::id(),
            now_epoch_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn drives_and_shortcuts_include_home_and_root_drive() {
        let drives = list_local_drives_and_shortcuts();
        assert!(
            drives.iter().any(|d| d.kind == "home" && !d.path.is_empty()),
            "expected home shortcut in {drives:?}"
        );
        #[cfg(windows)]
        assert!(
            drives.iter().any(|d| d.kind == "drive" && d.path.ends_with(":\\")),
            "expected at least one Windows drive in {drives:?}"
        );
        #[cfg(not(windows))]
        assert!(
            drives.iter().any(|d| d.kind == "drive" && d.path == "/"),
            "expected root drive '/' in {drives:?}"
        );
    }

    #[test]
    fn list_local_dir_sorts_dirs_first_and_resolves_home_and_drive() {
        let root = make_temp_dir("listing");
        std::fs::create_dir_all(root.join("zeta_dir")).unwrap();
        std::fs::create_dir_all(root.join("alpha_dir")).unwrap();
        std::fs::File::create(root.join("beta.txt")).unwrap();
        std::fs::File::create(root.join("Alpha.log")).unwrap();

        let listing = list_local_dir(Some(&root.to_string_lossy())).unwrap();
        assert_eq!(listing.current_path, display_clean_path(&root));
        assert!(listing.parent_path.is_some());
        assert_eq!(
            listing.separator,
            if cfg!(windows) { "\\" } else { "/" }
        );
        assert!(!listing.drives.is_empty());

        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["alpha_dir", "zeta_dir", "Alpha.log", "beta.txt"]);
        assert!(listing.entries[0].is_dir);
        assert!(listing.entries[1].is_dir);
        assert!(!listing.entries[2].is_dir);
        assert!(!listing.entries[3].is_dir);

        // None / empty / ~ resolve to home directory without error
        let home_clean = display_clean_path(&default_user_home_dir());
        assert_eq!(list_local_dir(None).unwrap().current_path, home_clean);
        assert_eq!(list_local_dir(Some("   ")).unwrap().current_path, home_clean);
        assert_eq!(list_local_dir(Some("~")).unwrap().current_path, home_clean);

        #[cfg(windows)]
        {
            let drive_listing = list_local_dir(Some("C:")).unwrap();
            assert_eq!(drive_listing.current_path, "C:\\");
            assert_eq!(drive_listing.parent_path, None);
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn create_local_dir_creates_and_rejects_duplicates_and_traversal() {
        let root = make_temp_dir("create-dir");
        let root_str = root.to_string_lossy().into_owned();

        let created = create_local_dir(&root_str, "releases").unwrap();
        assert!(created.is_dir);
        assert_eq!(created.name, "releases");
        assert!(root.join("releases").is_dir());

        // Duplicate rejected
        assert!(create_local_dir(&root_str, "releases").is_err());

        // Traversal & invalid entry names rejected
        for bad in ["", "   ", ".", "..", "../evil", "a/b", "a\\b", "bad\0name"] {
            assert!(
                create_local_dir(&root_str, bad).is_err(),
                "expected invalid name '{bad}' to be rejected"
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_local_entry_renames_and_rejects_conflicts_and_traversal() {
        let root = make_temp_dir("rename");
        let file_a = root.join("alpha.txt");
        let file_b = root.join("beta.txt");
        std::fs::File::create(&file_a).unwrap();
        std::fs::File::create(&file_b).unwrap();

        // Reject collision with distinct existing entry
        assert!(rename_local_entry(&file_a.to_string_lossy(), "beta.txt").is_err());

        // Reject traversal / invalid names
        for bad in ["", ".", "..", "../escape.txt", "sub/file.txt", "sub\\file.txt"] {
            assert!(
                rename_local_entry(&file_a.to_string_lossy(), bad).is_err(),
                "expected invalid rename '{bad}' to fail"
            );
        }

        // Valid rename
        let renamed = rename_local_entry(&file_a.to_string_lossy(), "gamma.txt").unwrap();
        assert_eq!(renamed.name, "gamma.txt");
        assert!(!file_a.exists());
        assert!(root.join("gamma.txt").is_file());

        // Case-only rename on Windows succeeds
        #[cfg(windows)]
        {
            let case_renamed =
                rename_local_entry(&root.join("gamma.txt").to_string_lossy(), "Gamma.txt").unwrap();
            assert_eq!(case_renamed.name, "Gamma.txt");
        }

        // Missing source rejected
        assert!(rename_local_entry(&root.join("does-not-exist.txt").to_string_lossy(), "x.txt").is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_local_entry_removes_files_and_dirs_and_blocks_root_and_home() {
        let root = make_temp_dir("delete");
        let file_path = root.join("temp.log");
        std::fs::File::create(&file_path).unwrap();
        delete_local_entry(&file_path.to_string_lossy()).unwrap();
        assert!(!file_path.exists());

        let nested_dir = root.join("nested");
        std::fs::create_dir_all(nested_dir.join("child")).unwrap();
        std::fs::File::create(nested_dir.join("child").join("data.bin")).unwrap();
        delete_local_entry(&nested_dir.to_string_lossy()).unwrap();
        assert!(!nested_dir.exists());

        // Safety guards: empty path, root, home
        assert!(delete_local_entry("").is_err());
        assert!(delete_local_entry("   ").is_err());
        #[cfg(windows)]
        {
            assert!(delete_local_entry("C:\\").is_err());
            assert!(delete_local_entry("C:").is_err());
        }
        #[cfg(not(windows))]
        assert!(delete_local_entry("/").is_err());

        let home = default_user_home_dir();
        assert!(delete_local_entry(&home.to_string_lossy()).is_err());
        assert!(delete_local_entry("~").is_err());

        let _ = std::fs::remove_dir_all(&root);
    }
}
