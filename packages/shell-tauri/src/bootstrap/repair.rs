// The installer holds both locks. Unlike the keepalive hint, this check
// authorizes removal of a transaction and must validate its full contents.
use crate::platform::{paths, regular_if_present};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(super) const FORWARDER: &str = "#!/bin/sh\n# qbase-managed-forwarder\nexec \"$HOME/.local/share/qbase/managed/bin/qbase\" \"$@\"\n";

pub(super) struct Plan {
    pub internal: Option<String>,
    pub external: Option<String>,
    pub write_forwarder: bool,
    pub retire_state: bool,
}

fn read_entry(path: &Path) -> Result<Option<String>> {
    if !regular_if_present(path)? {
        return Ok(None);
    }
    paths::read_launcher(path).map(Some)
}

pub(super) fn direct_release(root: &Path, text: &str) -> Result<String> {
    // Missing payloads are repairable, but only a full template identifies an entry.
    let (_, suffix) = text.rsplit_once("release.").context("unknown launcher")?;
    let id = suffix.split(['"', '\\', '/']).next().unwrap_or_default();
    let name = format!("release.{id}");
    ensure!(paths::matches_launcher(root, &name, text));
    Ok(name)
}

pub(super) fn inspect(root: &Path, target: &Path, cli: Option<(&Path, bool)>) -> Result<Plan> {
    let root = dunce::canonicalize(root)?;
    let bin = root.join("bin");
    if bin.try_exists()? || bin.is_symlink() {
        paths::plain(&bin, true)?;
    }
    let internal = read_entry(target)?;
    let active = internal
        .as_deref()
        .map(|s| direct_release(&root, s))
        .transpose()?;
    #[cfg(unix)]
    let mut active = active;
    // Keep the fixed legacy path for journal validation, but never publish
    // over a foreign entry or use it as evidence of an active release.
    #[cfg(unix)]
    let (external, write_forwarder) = if let Some((path, enable)) = cli {
        match entry(&root, path) {
            Err(_) => (None, false),
            Ok(None) => (None, enable),
            Ok(Some(text)) => {
                let legacy = direct_release(&root, &text).ok();
                let migrate = legacy.is_some();
                active = active.or(legacy);
                (Some(text), migrate)
            }
        }
    } else {
        (None, false)
    };
    #[cfg(windows)]
    let (external, write_forwarder) = (None, false);
    let state = root.join("update-state.json");
    let retire_state = regular_if_present(&state)?;
    if retire_state {
        let tx: Value = serde_json::from_slice(&fs::read(state)?)?;
        let internal_path = bin.join(target.file_name().context("launcher name")?);
        let launcher = transaction_path(&tx["launcher_path"])?;
        let internal_match = same_path(&launcher, &internal_path);
        let legacy_match = cli.is_some_and(|(path, _)| same_path(&launcher, path));
        ensure!(internal_match || legacy_match);
        validate_terminal(&tx, &root, active.as_deref())?;
    }
    Ok(Plan {
        internal,
        external,
        write_forwarder,
        retire_state,
    })
}

fn same_path(actual: &Path, expected: &Path) -> bool {
    // Windows paths have already been canonicalized. Path components normalize
    // the drive letter without folding case-sensitive directory names.
    #[cfg(windows)]
    return actual == expected;
    #[cfg(not(windows))]
    return actual.as_os_str() == expected.as_os_str();
}

fn transaction_path(value: &Value) -> Result<PathBuf> {
    let raw = value.as_str().context("transaction path")?;
    #[cfg(windows)]
    let raw = raw.replace('/', r"\");
    let path = Path::new(&raw);
    ensure!(path.is_absolute());
    #[cfg(not(windows))]
    return Ok(path.to_owned());
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        // Do not resolve arbitrary UNC/device names from a transaction.
        ensure!(
            matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        );
        ensure!(!path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir)));
        let parent = path.parent().context("transaction parent")?;
        paths::plain(parent, true)?;
        let parent = dunce::canonicalize(parent)?;
        let leaf = path.file_name().context("transaction filename")?;
        let candidate = parent.join(leaf);
        match fs::symlink_metadata(&candidate) {
            // The previous release may have already been garbage collected.
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(candidate),
            result => {
                let metadata = result?;
                paths::plain(&candidate, metadata.is_dir())?;
                let canonical = dunce::canonicalize(&candidate)?;
                ensure!(canonical.parent().is_some_and(|p| same_path(p, &parent)));
                Ok(canonical)
            }
        }
    }
}

fn release_name(value: &Value, root: &Path) -> Result<String> {
    let path = transaction_path(value)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .context("release name")?;
    // Canonicalization may restore the on-disk case even for a misspelled ID.
    ensure!(Path::new(value.as_str().context("release path")?).file_name() == path.file_name());
    ensure!(paths::release(name) && same_path(&path, &root.join(name)));
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        result => {
            result?;
            paths::plain(&path, true)?;
            ensure!(same_path(&dunce::canonicalize(&path)?, &path));
        }
    }
    Ok(name.to_owned())
}

// time's RFC3339 parser accepts arbitrary date/time separators and leap
// seconds. Neither is a valid timestamp for the Node update journal.
fn timestamp(value: &Value) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    let bytes = s.as_bytes();
    if bytes.get(10) != Some(&b'T') || !matches!(bytes.get(17), Some(b'0'..=b'5')) {
        return false;
    }
    let Some(tail) = bytes.get(19..) else {
        return false;
    };
    let fraction = match tail {
        [fraction @ .., b'Z'] => fraction,
        [fraction @ .., b'+' | b'-', _, _, b':', _, _] => fraction,
        _ => return false,
    };
    (fraction.is_empty()
        || matches!(fraction, [b'.', digits @ ..] if !digits.is_empty() && digits.iter().all(u8::is_ascii_digit)))
        && OffsetDateTime::parse(s, &Rfc3339).is_ok()
}

// Mirrors distribution.ts decodeUpdateState / isTerminalUpdate. The updater
// writes ISO timestamps. Refuse ambiguous legacy date formats during repair.
fn validate_terminal(tx: &Value, root: &Path, active: Option<&str>) -> Result<()> {
    ensure!(tx["schema_version"] == 1 && tx["daemon_was_running"].is_boolean());
    for key in ["transaction_id", "from_version", "to_version"] {
        ensure!(tx[key].as_str().is_some_and(|s| !s.trim().is_empty()));
    }
    ensure!(timestamp(&tx["started_at"]) && tx.get("finished_at").is_none_or(timestamp));
    ensure!(tx.get("old_daemon_restored").is_none_or(Value::is_boolean));
    ensure!(tx.get("error").is_none_or(Value::is_string));
    ensure!(tx.get("child_pid").is_none_or(|pid| pid
        .as_u64()
        .is_some_and(|n| (1..=9_007_199_254_740_991).contains(&n))));
    let from = release_name(&tx["from_release"], root)?;
    let to = release_name(&tx["to_release"], root)?;
    ensure!(from != to);
    if let Some(previous) = tx.get("previous_launcher") {
        ensure!(previous
            .as_str()
            .is_some_and(|s| paths::matches_launcher(root, &from, s)));
    }
    let terminal_release = match tx["state"].as_str() {
        Some("committed") => {
            ensure!(tx.get("finished_at").is_some());
            to
        }
        Some("rolled_back") => {
            if tx["daemon_was_running"] == true {
                ensure!(tx.get("previous_launcher").is_some() && tx["old_daemon_restored"] == true);
            }
            from
        }
        _ => anyhow::bail!("update requires reconciliation"),
    };
    if let Some(active) = active {
        ensure!(terminal_release == active);
    } else {
        // read_entry distinguishes NotFound from unsafe entries. Without a
        // direct launcher, require the journal's terminal release to still
        // exist under its exact name in the managed root.
        let dir = root.join(&terminal_release);
        paths::plain(&dir, true)?;
        ensure!(same_path(&dunce::canonicalize(&dir)?, &dir));
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn entry(root: &Path, path: &Path) -> Result<Option<String>> {
    let bin = path.parent().context("bin")?;
    if bin.try_exists()? || bin.is_symlink() {
        paths::plain(bin, true)?;
    }
    if !regular_if_present(path)? {
        return Ok(None);
    }
    let text = paths::read_launcher(path)?;
    if !crate::platform::legacy_preview::is_forwarder(root, &text, FORWARDER) {
        direct_release(root, &text)?;
    }
    Ok(Some(text))
}
