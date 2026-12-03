use crate::models::{FileConflictPolicy, RemoteFileEntryDto};
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const DEFAULT_TRANSFER_CHUNK_SIZE: usize = 128 * 1024;
pub const MAX_TRANSFER_CHUNK_SIZE: usize = 256 * 1024;
pub const MAX_IN_FLIGHT_CHUNKS: usize = 8;

/// Lowercase hexadecimal encoding for SHA-256 digests and short tokens.
pub fn encode_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    encode_hex_lower(&hasher.finalize())
}

/// Sanitizes a host label/id into a safe single directory component on Windows & Unix.
pub fn sanitize_host_folder_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_underscore = false;
    for ch in raw.trim().chars() {
        let forbidden = matches!(
            ch,
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\0'..='\x1f'
        );
        if forbidden {
            if !prev_underscore && !out.is_empty() {
                out.push('_');
                prev_underscore = true;
            }
        } else {
            out.push(ch);
            prev_underscore = false;
        }
    }
    let trimmed = out.trim_matches(|c| c == '.' || c == ' ' || c == '_');
    let candidate = if trimmed.is_empty() {
        "host".to_string()
    } else {
        trimmed.chars().take(64).collect::<String>()
    };

    let upper = candidate.to_ascii_uppercase();
    let is_windows_reserved = matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_windows_reserved {
        format!("{candidate}_host")
    } else {
        candidate
    }
}

/// Validates a single directory or file entry name (no path separators, no `.` / `..`, no NUL).
pub fn validate_single_entry_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("파일 또는 폴더 이름이 비어 있습니다.".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("'.' 또는 '..'은 유효한 이름이 아닙니다.".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("이름에 경로 구분자(`/`, `\\`)나 제어 문자를 포함할 수 없습니다.".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("이름에 제어 문자를 포함할 수 없습니다.".to_string());
    }
    Ok(trimmed.to_string())
}

/// Lexically normalizes a path without touching the filesystem (resolves `.` and `..`).
pub fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            Component::Normal(seg) => out.push(seg),
        }
    }
    out
}

/// Returns a sensible default home directory on the current host.
pub fn default_user_home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| {
            std::env::current_dir().unwrap_or_else(|_| {
                #[cfg(windows)]
                {
                    PathBuf::from("C:\\")
                }
                #[cfg(not(windows))]
                {
                    PathBuf::from("/")
                }
            })
        })
}

fn clean_canonical(path: &Path) -> Result<PathBuf, std::io::Error> {
    let canon = std::fs::canonicalize(path)?;
    Ok(PathBuf::from(display_clean_path(&canon)))
}

/// Resolves a user-requested path under an optional `--file-root` sandbox directory,
/// strictly preventing path traversal (`..`) and symlink escape outside `file_root`.
pub fn resolve_sandboxed_path(
    requested: Option<&str>,
    file_root: Option<&Path>,
) -> Result<PathBuf, String> {
    let req_trimmed = requested.map(str::trim).filter(|s| !s.is_empty());
    if let Some(raw) = req_trimmed {
        if raw.contains('\0') {
            return Err("경로에 NUL 문자를 포함할 수 없습니다.".to_string());
        }
    }

    if let Some(root) = file_root {
        let canon_root = clean_canonical(root)
            .map_err(|e| format!("파일 전송 루트 디렉터리('{}') 확인 실패: {e}", root.display()))?;

        let candidate = match req_trimmed {
            None | Some("~") | Some(".") | Some("/") | Some("\\") => canon_root.clone(),
            Some(raw) => {
                let raw_clean = display_clean_path(Path::new(raw));
                let raw_path = Path::new(&raw_clean);
                if raw_path.is_absolute() {
                    let norm = lexical_normalize(raw_path);
                    if norm.starts_with(&canon_root) {
                        norm
                    } else if raw_clean.starts_with('/') || raw_clean.starts_with('\\') {
                        // Allow virtual root-relative POSIX-style path like `/subdir` inside `--file-root`
                        let stripped = raw_clean.trim_start_matches(['/', '\\']);
                        lexical_normalize(&canon_root.join(stripped))
                    } else {
                        return Err(format!(
                            "접근 거부: 허용된 루트 디렉터리('{}') 밖의 경로에 접근할 수 없습니다.",
                            canon_root.display()
                        ));
                    }
                } else {
                    lexical_normalize(&canon_root.join(raw_path))
                }
            }
        };

        if !candidate.starts_with(&canon_root) {
            return Err(format!(
                "접근 거부: 허용된 루트 디렉터리('{}') 밖의 경로에 접근할 수 없습니다.",
                canon_root.display()
            ));
        }

        // Verify symlinks for the deepest existing ancestor (or the path itself if it exists).
        let mut probe = candidate.as_path();
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        while !probe.exists() {
            let Some(name) = probe.file_name() else {
                break;
            };
            tail.push(name.to_os_string());
            let Some(parent) = probe.parent() else {
                break;
            };
            probe = parent;
        }
        let canon_existing = clean_canonical(probe)
            .map_err(|e| format!("경로('{}') 확인 실패: {e}", candidate.display()))?;
        if !canon_existing.starts_with(&canon_root) {
            return Err(format!(
                "접근 거부: 심볼릭 링크가 허용된 루트 디렉터리('{}') 밖을 가리킵니다.",
                canon_root.display()
            ));
        }
        let mut final_path = canon_existing;
        for seg in tail.into_iter().rev() {
            final_path.push(seg);
        }
        if !final_path.starts_with(&canon_root) {
            return Err("접근 거부: 허용된 루트 디렉터리 밖의 경로입니다.".to_string());
        }
        Ok(final_path)
    } else {
        match req_trimmed {
            None | Some("~") => Ok(default_user_home_dir()),
            Some(raw) => {
                let expanded = if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
                    default_user_home_dir().join(rest)
                } else {
                    PathBuf::from(raw)
                };
                if expanded.exists() {
                    Ok(clean_canonical(&expanded).unwrap_or_else(|_| lexical_normalize(&expanded)))
                } else {
                    Ok(lexical_normalize(&expanded))
                }
            }
        }
    }
}

/// Splits a file name into `(stem, extension_with_dot)` while preserving dotfiles like `.bashrc`.
pub fn split_file_name_stem_ext(file_name: &str) -> (&str, &str) {
    if let Some(dot_idx) = file_name.rfind('.') {
        if dot_idx > 0 && dot_idx + 1 < file_name.len() {
            return (&file_name[..dot_idx], &file_name[dot_idx..]);
        }
    }
    (file_name, "")
}

/// Resolves a target file name under `exists` predicate according to `FileConflictPolicy`.
pub fn resolve_conflict_name<F>(
    file_name: &str,
    policy: FileConflictPolicy,
    mut exists: F,
) -> String
where
    F: FnMut(&str) -> bool,
{
    if policy == FileConflictPolicy::Overwrite || !exists(file_name) {
        return file_name.to_string();
    }
    let (stem, ext) = split_file_name_stem_ext(file_name);
    for idx in 1..=9999u32 {
        let candidate = format!("{stem} ({idx}){ext}");
        if !exists(&candidate) {
            return candidate;
        }
    }
    format!("{stem} ({}){ext}", crate::models::now_epoch_ms())
}

/// Resolves a local/agent filesystem path inside `dir` applying `FileConflictPolicy`.
pub fn resolve_conflict_fs_path(
    dir: &Path,
    file_name: &str,
    policy: FileConflictPolicy,
) -> PathBuf {
    let resolved_name = resolve_conflict_name(file_name, policy, |cand| dir.join(cand).exists());
    dir.join(resolved_name)
}

/// Resolves an arbitrary target file path (splitting parent dir + file name) applying `FileConflictPolicy`.
pub fn resolve_conflict_target_path(target_path: &Path, policy: FileConflictPolicy) -> PathBuf {
    if policy == FileConflictPolicy::Overwrite || !target_path.exists() {
        return target_path.to_path_buf();
    }
    let parent = target_path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = target_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("download.bin");
    resolve_conflict_fs_path(parent, file_name, policy)
}

/// Generates a unique temporary `.part` path in the same directory as `final_path`
/// so atomic rename works on the same filesystem without partial clobbering.
pub fn part_temp_path(final_path: &Path, transfer_id: &str) -> PathBuf {
    let short_id: String = transfer_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect();
    let suffix = if short_id.is_empty() {
        "tmp".to_string()
    } else {
        short_id
    };
    let file_name = final_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let part_name = format!(".{file_name}.prism-part.{suffix}");
    match final_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.join(part_name),
        _ => PathBuf::from(part_name),
    }
}

/// Atomically moves `part_path` into `final_path`, handling Windows existing-destination semantics.
pub async fn finalize_part_file(
    part_path: &Path,
    final_path: &Path,
    overwrite: bool,
) -> Result<(), String> {
    if overwrite && final_path.exists() {
        #[cfg(windows)]
        {
            let _ = tokio::fs::remove_file(final_path).await;
        }
    }
    tokio::fs::rename(part_path, final_path)
        .await
        .map_err(|e| format!("임시 파일 최종 반영 실패 ('{}'): {e}", final_path.display()))
}

/// Formats POSIX permission bits (e.g. `0o755`) as `"rwxr-xr-x"`.
pub fn format_unix_permissions(mode: u32) -> String {
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut out = String::with_capacity(9);
    for (mask, ch) in bits {
        out.push(if (mode & mask) != 0 { ch } else { '-' });
    }
    out
}

/// Strips Windows `\\?\` extended-length prefix for clean UI display.
pub fn display_clean_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{stripped}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw.into_owned()
}

/// Computes the parent directory string, respecting an optional root boundary.
pub fn compute_fs_parent_path(path: &Path, file_root: Option<&Path>) -> Option<String> {
    if let Some(root) = file_root {
        let canon_root = clean_canonical(root).ok()?;
        let canon_path = clean_canonical(path).unwrap_or_else(|_| PathBuf::from(display_clean_path(path)));
        if canon_path == canon_root || !canon_path.starts_with(&canon_root) {
            return None;
        }
    }
    let parent = path.parent()?;
    if parent == path || parent.as_os_str().is_empty() {
        return None;
    }
    Some(display_clean_path(parent))
}

/// Reads metadata for a local/agent filesystem entry into `RemoteFileEntryDto`.
pub fn metadata_to_entry_dto(path: &Path, name: String, meta: &std::fs::Metadata) -> RemoteFileEntryDto {
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);

    #[cfg(unix)]
    let permissions = {
        use std::os::unix::fs::PermissionsExt;
        Some(format_unix_permissions(meta.permissions().mode()))
    };
    #[cfg(not(unix))]
    let permissions = {
        if meta.permissions().readonly() {
            Some("r--".to_string())
        } else {
            Some("rw-".to_string())
        }
    };

    RemoteFileEntryDto {
        name,
        path: display_clean_path(path),
        is_dir: meta.is_dir(),
        size: if meta.is_dir() { 0 } else { meta.len() },
        modified_ms,
        readonly: meta.permissions().readonly(),
        permissions,
    }
}

/// Standard directory entry sort: directories first, then case-insensitive name.
pub fn sort_remote_entries(entries: &mut [RemoteFileEntryDto]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_host_folder_strips_invalid_chars_and_reserved_names() {
        assert_eq!(sanitize_host_folder_name("Prod Linux (Seoul)"), "Prod Linux (Seoul)");
        assert_eq!(sanitize_host_folder_name("bad:/name*?<>|"), "bad_name");
        assert_eq!(sanitize_host_folder_name("CON"), "CON_host");
        assert_eq!(sanitize_host_folder_name("nul"), "nul_host");
        assert_eq!(sanitize_host_folder_name("...   "), "host");
    }

    #[test]
    fn validate_single_entry_name_rejects_traversal() {
        assert!(validate_single_entry_name("logs").is_ok());
        assert!(validate_single_entry_name("my file (1).txt").is_ok());
        assert!(validate_single_entry_name("").is_err());
        assert!(validate_single_entry_name(".").is_err());
        assert!(validate_single_entry_name("..").is_err());
        assert!(validate_single_entry_name("../etc").is_err());
        assert!(validate_single_entry_name("a/b").is_err());
        assert!(validate_single_entry_name("a\\b").is_err());
        assert!(validate_single_entry_name("a\0b").is_err());
    }

    #[test]
    fn conflict_rename_increments_and_preserves_extensions_and_dotfiles() {
        let existing = ["report.pdf", "report (1).pdf", ".bashrc"];
        assert_eq!(
            resolve_conflict_name("report.pdf", FileConflictPolicy::Overwrite, |n| existing.contains(&n)),
            "report.pdf"
        );
        assert_eq!(
            resolve_conflict_name("report.pdf", FileConflictPolicy::Rename, |n| existing.contains(&n)),
            "report (2).pdf"
        );
        assert_eq!(
            resolve_conflict_name(".bashrc", FileConflictPolicy::Rename, |n| existing.contains(&n)),
            ".bashrc (1)"
        );
        assert_eq!(
            resolve_conflict_name("new.txt", FileConflictPolicy::Rename, |n| existing.contains(&n)),
            "new.txt"
        );
    }

    #[test]
    fn resolve_sandboxed_path_blocks_parent_traversal() {
        let base = std::env::temp_dir().join(format!(
            "prism-sandbox-test-{}",
            std::process::id()
        ));
        let sub = base.join("inside");
        let _ = std::fs::create_dir_all(&sub);

        let ok = resolve_sandboxed_path(Some("inside"), Some(&base)).unwrap();
        assert!(ok.ends_with("inside"));

        let root_ok = resolve_sandboxed_path(None, Some(&base)).unwrap();
        assert_eq!(root_ok, clean_canonical(&base).unwrap());

        let abs_ok = resolve_sandboxed_path(Some(&sub.to_string_lossy()), Some(&base)).unwrap();
        assert_eq!(abs_ok, clean_canonical(&sub).unwrap());

        let escaped = resolve_sandboxed_path(Some("../../etc/passwd"), Some(&base));
        assert!(escaped.is_err(), "expected traversal escape to fail");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn format_unix_permissions_matches_standard_rwx() {
        assert_eq!(format_unix_permissions(0o755), "rwxr-xr-x");
        assert_eq!(format_unix_permissions(0o644), "rw-r--r--");
        assert_eq!(format_unix_permissions(0o400), "r--------");
    }
}
