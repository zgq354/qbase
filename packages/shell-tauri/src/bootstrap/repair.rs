// The installer holds both locks. Unlike the keepalive hint, this check
// authorizes removal of a transaction and must validate its full contents.
use super::{paths, regular_if_present};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::{fs, io, path::Path};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(super) const FORWARDER: &str = "#!/bin/sh\n# qbase-preview-forwarder\nexec \"$HOME/.local/share/qbase/preview/bin/qbase\" \"$@\"\n";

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

fn direct_release(root: &Path, text: &str) -> Result<String> {
    // Missing payloads are repairable, but only a full template identifies an entry.
    let (_, suffix) = text.rsplit_once("release.").context("unknown launcher")?;
    let id = suffix.split(['"', '\\']).next().unwrap_or_default();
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
    let mut active = internal
        .as_deref()
        .map(|s| direct_release(&root, s))
        .transpose()?;
    let mut external = None;
    let mut write_forwarder = false;
    if let Some((path, enable)) = cli {
        external = read_entry(path)?;
        let absolute = FORWARDER.replace(
            "$HOME/.local/share/qbase/preview",
            &paths::shell_path(&root),
        );
        match external.as_deref() {
            None => write_forwarder = enable,
            Some(text) if text == FORWARDER || text == absolute => {}
            Some(text) => {
                let legacy = direct_release(&root, text)?;
                active.get_or_insert(legacy);
                write_forwarder = true;
            }
        }
    }
    let state = root.join("update-state.json");
    let retire_state = regular_if_present(&state)?;
    if retire_state {
        let tx: Value = serde_json::from_slice(&fs::read(state)?)?;
        let active = active.context("update without active launcher")?;
        let internal_path = bin.join(target.file_name().context("launcher name")?);
        let internal_match =
            internal.is_some() && tx["launcher_path"].as_str() == internal_path.to_str();
        let legacy_match =
            cli.is_some_and(|(path, _)| tx["launcher_path"].as_str() == path.to_str());
        ensure!(tx["launcher_path"].is_string() && (internal_match || legacy_match));
        validate_terminal(&tx, &root, &active)?;
    }
    Ok(Plan {
        internal,
        external,
        write_forwarder,
        retire_state,
    })
}

fn release_name<'a>(value: &'a Value, root: &Path) -> Result<&'a str> {
    let raw = value.as_str().context("release path")?;
    let path = Path::new(raw);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .context("release name")?;
    ensure!(paths::release(name) && root.join(name).to_str() == Some(raw));
    // GC can remove the inactive release. An existing path must be canonical.
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        result => {
            result?;
            paths::plain(path, true)?;
            ensure!(dunce::canonicalize(path)?.to_str() == Some(raw));
        }
    }
    Ok(name)
}

// Mirrors distribution.ts decodeUpdateState / isTerminalUpdate. The updater
// writes ISO timestamps. Refuse ambiguous legacy date formats during repair.
fn validate_terminal(tx: &Value, root: &Path, active: &str) -> Result<()> {
    let timestamp = |v: &Value| {
        v.as_str()
            .is_some_and(|s| OffsetDateTime::parse(s, &Rfc3339).is_ok())
    };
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
            .is_some_and(|s| paths::matches_launcher(root, from, s)));
    }
    match tx["state"].as_str() {
        Some("committed") => ensure!(to == active && tx.get("finished_at").is_some()),
        Some("rolled_back") => {
            ensure!(from == active);
            if tx["daemon_was_running"] == true {
                ensure!(tx.get("previous_launcher").is_some() && tx["old_daemon_restored"] == true);
            }
        }
        _ => anyhow::bail!("update requires reconciliation"),
    }
    Ok(())
}
