//! Re-export of the shared binary-path resolver.
//!
//! Most callers use the shared `teamclu-binpath` lookup. Git additionally
//! needs the active daemon's branded cache directory.
pub use teamclu_binpath::*;

pub fn resolve_binary(
    name: &str,
    configured: Option<&str>,
    extra: &[std::path::PathBuf],
) -> String {
    if name == "git" && configured.is_none() && extra.is_empty() {
        if let Some(git) = find_app_git() {
            return git.to_string_lossy().into_owned();
        }
    }
    teamclu_binpath::resolve_binary(name, configured, extra)
}

pub fn find_app_git() -> Option<std::path::PathBuf> {
    find_git(&crate::config::layout::cache_dir().join("git"))
}
