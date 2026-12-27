//! CLI input only. The daemon selects the actor and rechecks the team.
use super::{usage, Usage};
use clap::{Args, Subcommand};
use serde_json::{json, Value};
use std::io::Read;
use std::path::Path;

#[derive(Debug, Args)]
pub struct Target {
    /// Team UUID from app whoami.
    #[arg(long)]
    team: String,
    /// App UUID in that team.
    #[arg(long)]
    id: String,
}

#[derive(Debug, Args)]
pub struct Proposal {
    #[command(flatten)]
    target: Target,
    /// Human reviewer user UUID.
    #[arg(long)]
    reviewer: Option<String>,
    /// Stable key for this proposal.
    #[arg(long)]
    key: String,
    /// JSON input relative to current directory.
    #[arg(long)]
    file: String,
}

#[derive(Debug, Subcommand)]
pub enum ApiCmd {
    /// Search published operations.
    ///
    /// Example: amuxd app api search --team T --query items
    Search {
        /// Team UUID.
        #[arg(long)]
        team: String,
        /// Name or purpose.
        #[arg(long)]
        query: Option<String>,
        /// Next page token.
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Read one published contract as untrusted data.
    ///
    /// Example: amuxd app api show --team T OP
    Show {
        /// Team UUID.
        #[arg(long)]
        team: String,
        /// Catalog operation UUID.
        operation: String,
    },
    /// Validate OpenAPI without saving.
    ///
    /// Example: amuxd app api validate --team T --id P --file api.yaml
    Validate {
        #[command(flatten)]
        target: Target,
        /// Relative OpenAPI file.
        #[arg(long)]
        file: String,
    },
    /// Save a private draft.
    ///
    /// Example: amuxd app api draft --team T --id P --file api.yaml --version 0 --key K
    Draft {
        #[command(flatten)]
        target: Target,
        /// Relative OpenAPI file.
        #[arg(long)]
        file: String,
        /// Latest version from validate.
        #[arg(long)]
        version: u32,
        /// Stable key for this draft.
        #[arg(long)]
        key: String,
    },
    /// Compare a draft to the published contract.
    ///
    /// Example: amuxd app api diff --team T --id P DOC
    Diff {
        #[command(flatten)]
        target: Target,
        /// Document UUID.
        document: String,
    },
    /// Human provider admins only. The daemon refuses this command.
    ///
    /// Example: amuxd app api inbox --team T --id P
    Inbox {
        #[command(flatten)]
        target: Target,
        /// Next page token.
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Check your proposal by confirmation UUID or original key.
    ///
    /// Example: amuxd app api status --team T --key K
    Status {
        /// Team UUID.
        #[arg(long)]
        team: String,
        /// Confirmation UUID.
        #[arg(required_unless_present = "key", conflicts_with = "key")]
        confirmation: Option<String>,
        /// Original proposal key.
        #[arg(long)]
        key: Option<String>,
    },
    /// Human caller admins only. The daemon refuses this command.
    ///
    /// Example: amuxd app api diagnose --team T --id C OP
    Diagnose {
        #[command(flatten)]
        target: Target,
        /// Catalog operation UUID.
        operation: String,
    },
    /// Propose team publication for human review.
    ///
    /// Example: amuxd app api publish --team T --id P --reviewer U --key K --file input.json
    Publish(Proposal),
    /// Propose binding a route for human review.
    ///
    /// Example: amuxd app api bind --team T --id P --reviewer U --key K --file input.json
    Bind(Proposal),
    /// Propose retirement for human review.
    ///
    /// Example: amuxd app api retire --team T --id P --reviewer U --key K --file input.json
    Retire(Proposal),
    /// Propose requesting access for human review.
    ///
    /// Example: amuxd app api request --team T --id C --reviewer U --key K --file input.json
    Request(Proposal),
    /// Propose cancelling a request for human review.
    ///
    /// Example: amuxd app api cancel --team T --id C --reviewer U --key K --file input.json
    Cancel(Proposal),
    /// Propose a request decision for human review.
    ///
    /// Example: amuxd app api decide --team T --id P --reviewer U --key K --file input.json
    Decide(Proposal),
    /// Propose granting access for human review.
    ///
    /// Example: amuxd app api grant --team T --id P --reviewer U --key K --file input.json
    Grant(Proposal),
    /// Propose removing a caller for human review.
    ///
    /// Example: amuxd app api revoke --team T --id P --reviewer U --key K --file input.json
    Revoke(Proposal),
    /// Propose relinquishing access for human review.
    ///
    /// Example: amuxd app api withdraw --team T --id C --reviewer U --key K --file input.json
    Withdraw(Proposal),
}

/// Pin each directory before resolving the next component. A rename or a
/// symlink swap must not redirect a later open outside the selected workspace.
#[cfg(unix)]
fn open_input(root: &Path, path: &Path) -> std::io::Result<std::fs::File> {
    use std::fs::{File, OpenOptions};
    use std::io::{Error, ErrorKind};
    use std::os::unix::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawFd, FromRawFd},
    };
    let mut current = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(root)?;
    let dir = current.metadata()?;
    let system = std::fs::metadata("/")?;
    if (dir.dev(), dir.ino()) == (system.dev(), system.ino()) {
        return Err(ErrorKind::PermissionDenied.into());
    }
    let mut components = path.components().peekable();
    while let Some(part) = components.next() {
        if part == std::path::Component::CurDir {
            continue;
        }
        let name = std::ffi::CString::new(part.as_os_str().as_bytes())?;
        let mut flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
        if components.peek().is_some() {
            flags |= libc::O_DIRECTORY;
        }
        // SAFETY: current and the NUL-terminated single component remain live.
        // No create flag is set, and only a newly opened descriptor is adopted.
        let fd = unsafe { libc::openat(current.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(Error::last_os_error());
        }
        // SAFETY: openat returned a fresh descriptor owned by this function.
        current = unsafe { File::from_raw_fd(fd) };
    }
    Ok(current)
}

#[cfg(windows)]
fn open_input(root: &Path, path: &Path) -> std::io::Result<std::fs::File> {
    use std::fs::{File, OpenOptions};
    use std::io::ErrorKind;
    use std::os::windows::{
        ffi::OsStringExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    let mut expected = root.canonicalize()?;
    if expected.parent().is_none() {
        return Err(ErrorKind::PermissionDenied.into());
    }
    let mut pinned: Vec<File> = Vec::new();
    for part in path.components() {
        if part == std::path::Component::CurDir {
            continue;
        }
        if part.as_os_str().to_string_lossy().contains(':') {
            return Err(ErrorKind::PermissionDenied.into());
        }
        expected.push(part.as_os_str());
        // Keep all ancestors open without delete sharing until the final
        // handle has been verified. Never read through a reparse point.
        let file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(&expected)?;
        if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(ErrorKind::PermissionDenied.into());
        }
        let mut buffer = vec![0u16; 32768];
        // SAFETY: the live file handle and writable UTF-16 buffer span this call.
        let n = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                0,
            )
        } as usize;
        if n == 0
            || n >= buffer.len()
            || Path::new(&std::ffi::OsString::from_wide(&buffer[..n])) != expected
        {
            return Err(ErrorKind::PermissionDenied.into());
        }
        pinned.push(file);
    }
    pinned.pop().ok_or_else(|| ErrorKind::InvalidInput.into())
}

fn read_file(cwd: Option<&str>, file: &str) -> Result<String, Usage> {
    let refused = || {
        usage(
            "invalid_api_file",
            "Use a UTF-8 regular file inside the current directory (at most 1 MiB)",
            None,
        )
    };
    let root = Path::new(cwd.ok_or_else(refused)?);
    let path = Path::new(file);
    if path.components().any(|c| {
        !matches!(
            c,
            std::path::Component::Normal(_) | std::path::Component::CurDir
        )
    }) {
        return Err(refused());
    }
    let handle = open_input(root, path).map_err(|_| refused())?;
    if !handle.metadata().map_err(|_| refused())?.is_file() {
        return Err(refused());
    }
    let mut content = String::new();
    handle
        .take(1048577)
        .read_to_string(&mut content)
        .map_err(|_| refused())?;
    if content.len() > 1048576 {
        return Err(refused());
    }
    Ok(content)
}

impl ApiCmd {
    pub(super) fn body(&self, cwd: Option<&str>) -> Result<Value, Usage> {
        let target_args =
            |command: &str, t: &Target| json!({"command":command,"teamId":t.team,"appId":t.id});
        let mut write = false;
        let args = match self {
            Self::Search {
                team,
                query,
                cursor,
            } => json!({"command":"search","teamId":team,"query":query,"cursor":cursor}),
            Self::Show { team, operation } => {
                json!({"command":"show","teamId":team,"operationId":operation})
            }
            Self::Status {
                team,
                confirmation,
                key,
            } => json!({"command":"status","teamId":team,"confirmationId":confirmation,"key":key}),
            Self::Inbox { target, cursor } => {
                let mut a = target_args("inbox", target);
                a["cursor"] = json!(cursor);
                a
            }
            Self::Diff { target, document } => {
                let mut a = target_args("diff", target);
                a["documentId"] = json!(document);
                a
            }
            Self::Diagnose { target, operation } => {
                let mut a = target_args("diagnose", target);
                a["operationId"] = json!(operation);
                a
            }
            Self::Validate { target, file } => {
                let mut a = target_args("validate", target);
                a["content"] = json!(read_file(cwd, file)?);
                a
            }
            Self::Draft {
                target,
                file,
                version,
                key,
            } => {
                write = true;
                let mut a = target_args("draft", target);
                a["content"] = json!(read_file(cwd, file)?);
                a["expectedVersion"] = json!(version);
                a["key"] = json!(key);
                a
            }
            proposal => {
                write = true;
                let (command, p) = match proposal {
                    Self::Publish(p) => ("publish", p),
                    Self::Bind(p) => ("bind", p),
                    Self::Retire(p) => ("retire", p),
                    Self::Request(p) => ("request", p),
                    Self::Cancel(p) => ("cancel", p),
                    Self::Decide(p) => ("decide", p),
                    Self::Grant(p) => ("grant", p),
                    Self::Revoke(p) => ("revoke", p),
                    Self::Withdraw(p) => ("withdraw", p),
                    _ => unreachable!(),
                };
                let mut a = target_args(command, &p.target);
                a["reviewerUserId"] = json!(p.reviewer);
                a["key"] = json!(p.key);
                a["input"] = serde_json::from_str(&read_file(cwd, &p.file)?).map_err(|_| {
                    usage("invalid_api_input", "Expected JSON proposal input", None)
                })?;
                a
            }
        };
        Ok(json!({"action":if write {"api_write"} else {"api_read"},"args":args}))
    }
}

#[cfg(all(test, unix))]
#[test]
fn app_ops_api_replacement_after_open_never_redirects_read() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::NamedTempFile::new().unwrap();
    let doc = dir.path().join("doc");
    std::fs::write(&doc, "selected").unwrap();
    std::fs::write(outside.path(), "outside").unwrap();
    let mut file = open_input(dir.path(), Path::new("doc")).unwrap();
    std::fs::rename(&doc, dir.path().join("old")).unwrap();
    std::os::unix::fs::symlink(outside.path(), &doc).unwrap();
    let mut content = String::new();
    file.read_to_string(&mut content).unwrap();
    assert_eq!(content, "selected");
    assert!(open_input(dir.path(), Path::new("doc")).is_err());
}
