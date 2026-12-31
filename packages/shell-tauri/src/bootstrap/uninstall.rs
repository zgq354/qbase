// Keep this list in sync with scripts/release/build.mjs. A directory name
// alone never authorizes recursive removal, including inside a release.
use super::repair;
use crate::platform::{legacy_preview, paths, regular_if_present};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

const DB: &str = "update.lock.sqlite";
const RELEASE_COMMON_PARTS: &[&str] = &[
    "install.json",
    "release.json",
    "release-v2.json",
    "cli.mjs",
    "LICENSE",
    "yaml.LICENSE",
];
#[cfg(unix)]
const NODE_PARTS: &[&str] = &[
    "node.LICENSE",
    "bin/node",
];
#[cfg(windows)]
const NODE_PARTS: &[&str] = &[
    "node.LICENSE",
    "node.exe",
];
#[cfg(unix)]
const GIT_PARTS: &[&str] = &[
    "git/COPYING",
    "git/bin/git",
    "git/bin/git-upload-pack",
    "git/bin/git-receive-pack",
];
#[cfg(target_os = "linux")]
const LINUX_PARTS: &[&str] = &[
    "git/git.copyright",
    "git/libpcre2-8-0.copyright",
    "git/zlib1g.copyright",
    "git/lib/libpcre2-8.so.0",
    "git/lib/libz.so.1",
];
#[cfg(not(target_os = "linux"))]
const LINUX_PARTS: &[&str] = &[];
#[cfg(windows)]
const GIT_PARTS: &[&str] = &[
    "git/LICENSE.txt",
    "git/bin/git.exe",
    "git/bin/git-receive-pack.exe",
    "git/bin/git-upload-pack.exe",
    "git/bin/busybox.exe",
    "git/bin/sh.exe",
    "git/bin/libiconv-2.dll",
    "git/bin/libintl-8.dll",
    "git/bin/libpcre2-8-0.dll",
    "git/bin/libz-1.dll",
    "git/ucrt64/share/licenses/brotli/LICENSE",
    "git/ucrt64/share/licenses/curl/LICENSE",
    "git/ucrt64/share/licenses/docx2txt-rs/COPYING",
    "git/ucrt64/share/licenses/expat/COPYING",
    "git/ucrt64/share/licenses/gettext-runtime/COPYING",
    "git/ucrt64/share/licenses/gettext-runtime/intl/COPYING.LIB",
    "git/ucrt64/share/licenses/gettext-runtime/libasprintf/COPYING",
    "git/ucrt64/share/licenses/gettext-runtime/libasprintf/COPYING.LIB",
    "git/ucrt64/share/licenses/libffi/LICENSE",
    "git/ucrt64/share/licenses/libgcc/COPYING.RUNTIME",
    "git/ucrt64/share/licenses/libgcc/COPYING3",
    "git/ucrt64/share/licenses/libiconv/COPYING",
    "git/ucrt64/share/licenses/libiconv/COPYING.LIB",
    "git/ucrt64/share/licenses/libiconv/libcharset/COPYING.LIB",
    "git/ucrt64/share/licenses/libiconv/README",
    "git/ucrt64/share/licenses/libpsl/COPYING",
    "git/ucrt64/share/licenses/libssh2/COPYING",
    "git/ucrt64/share/licenses/libstdc++/COPYING.RUNTIME",
    "git/ucrt64/share/licenses/libstdc++/COPYING3",
    "git/ucrt64/share/licenses/libtasn1/COPYING",
    "git/ucrt64/share/licenses/libtasn1/COPYING.LESSERv2",
    "git/ucrt64/share/licenses/libunistring/LICENSE",
    "git/ucrt64/share/licenses/libunistring/LICENSE.LIB",
    "git/ucrt64/share/licenses/libwinpthread/COPYING",
    "git/ucrt64/share/licenses/nghttp2/COPYING",
    "git/ucrt64/share/licenses/openssl/LICENSE",
    "git/ucrt64/share/licenses/pcre2/COPYING",
    "git/ucrt64/share/licenses/pcre2/LICENCE.md",
    "git/ucrt64/share/licenses/zlib/LICENSE",
    "git/ucrt64/share/licenses/zstd/LICENSE",
];

fn digest(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn json(path: &Path) -> Result<Value> {
    ensure!(paths::plain(path, false)?.len() <= 1024 * 1024);
    let text = fs::read_to_string(path)?;
    Ok(serde_json::from_str(text.trim_start_matches('\u{feff}'))?)
}

#[derive(Debug, PartialEq, Eq)]
enum Item {
    Directory,
    File(u64, std::time::SystemTime),
    GitHelper,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RuntimePartState {
    Missing,
    Complete,
    IncompleteOwned,
}

#[derive(Default, PartialEq, Eq)]
pub(super) struct Plan(BTreeMap<PathBuf, Item>);

impl Plan {
    fn file(&mut self, path: &Path) -> Result<()> {
        let meta = paths::plain(path, false)?;
        self.0
            .insert(path.to_owned(), Item::File(meta.len(), meta.modified()?));
        Ok(())
    }

    fn directory(&mut self, path: &Path) -> Result<()> {
        paths::plain(path, true)?;
        self.0.insert(path.to_owned(), Item::Directory);
        Ok(())
    }

    fn release(&mut self, root: &Path, dir: &Path) -> Result<()> {
        self.directory(dir)?;
        let mut allowed: BTreeMap<String, Option<String>> = RELEASE_COMMON_PARTS
            .iter()
            .map(|name| (name.to_string(), None))
            .collect();
        crate::platform::legacy_embedded_runtime::extend_legacy_embedded_release_parts(
            &mut allowed,
            NODE_PARTS,
            GIT_PARTS,
            LINUX_PARTS,
        );
        let install = dir.join("install.json");
        let receipt_name = legacy_preview::receipt_name(dir)?;
        allowed.insert(receipt_name.into(), None);
        let managed = regular_if_present(&install)?;
        if managed {
            let v = json(&install)?;
            ensure!(v["schema_version"] == 1 && v["install_kind"] == "managed");
            ensure!(
                v.get("channel").is_none() || v["channel"] == json(&dir.join(legacy_preview::receipt_name(dir)?))?["channel"],
                "install metadata channel mismatch"
            );
            if let Some(raw) = v.get("install_root") {
                let raw = raw.as_str().context("install root")?;
                ensure!(
                    Path::new(raw) == root
                        || Path::new(raw) == dunce::canonicalize(root)?
                        || raw == ".."
                );
            }
        }
        let platform = platform(std::env::consts::OS, std::env::consts::ARCH)?;
        let installed = json(&dir.join(receipt_name))?;
        legacy_preview::check_duplicate(dir, &installed, &mut allowed)?;
        ensure!(
            installed["schema_version"] == 1
                && installed["version"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty())
        );
        let components = ["node", "git", "cli"];
        for part in components {
            ensure!(
                installed[format!("{platform}-{part}")]
                    .as_str()
                    .is_some_and(is_valid_sha256),
                "missing component receipt"
            );
        }
        #[cfg(windows)]
        if regular_if_present(&dir.join("run.cmd"))? {
            let run = dir.join("run.cmd");
            ensure!(paths::plain(&run, false)?.len() <= 4096);
            let node_hash = installed[format!("{platform}-node")]
                .as_str()
                .context("node receipt")?;
            ensure!(
                fs::read_to_string(&run)? == crate::platform::windows_run_script(node_hash),
                "invalid shared runtime script"
            );
            allowed.insert("run.cmd".into(), None);
        }
        #[cfg(windows)]
        if regular_if_present(&dir.join("previous.cmd"))? {
            repair::direct_release(root, &paths::read_launcher(&dir.join("previous.cmd"))?)?;
            allowed.insert("previous.cmd".into(), None);
        }
        let receipt = dir.join("release-v2.json");
        let ui = dir.join("ui");
        if regular_if_present(&receipt)? || ui.is_symlink() || ui.try_exists()? {
            let v = json(&receipt)?;
            ensure!(
                v["schema_version"] == 2
                    && v["release_plan_id"]
                        .as_str()
                        .is_some_and(|s| !s.trim().is_empty())
                    && v["version"] == installed["version"]
                    && v["channel"] == installed["channel"]
                    && matches!(v["channel"].as_str(), Some("beta" | "stable" | "canary" | "preview"))
                    && v["ui_archive_sha256"].as_str().is_some_and(is_valid_sha256)
                    && components
                        .iter()
                        .all(|part| v[*part] == installed[format!("{platform}-{part}")])
            );
            paths::plain(&ui, true)?;
            let manifest_path = ui.join("ui-manifest.json");
            let manifest = json(&manifest_path)?;
            ensure!(v["ui_manifest_sha256"] == digest(&manifest_path)?);
            ensure!(
                manifest["schema_version"] == 1
                    && manifest["entry"] == "index.html"
                    && v["ui_version"]
                        .as_str()
                        .is_some_and(|s| !s.trim().is_empty())
                    && manifest["ui_version"] == v["ui_version"]
            );
            allowed.insert("ui/ui-manifest.json".into(), None);
            for file in manifest["files"].as_array().context("ui files")? {
                let name = file["path"].as_str().context("ui file")?;
                let hash = file["sha256"].as_str().context("ui digest")?;
                ensure!(
                    is_valid_sha256(hash)
                        && (name == "index.html"
                            || name == format!("assets/{hash}.js")
                            || name == format!("assets/{hash}.css"))
                );
                ensure!(allowed
                    .insert(format!("ui/{name}"), Some(hash.to_owned()))
                    .is_none());
            }
            ensure!(allowed.contains_key("ui/index.html"));
        }
        self.parts(dir, "", &allowed)?;
        // Traversal rejects extra files. Also require every declared UI file.
        for (name, hash) in allowed {
            if hash.is_some() {
                ensure!(self.0.contains_key(&dir.join(name)), "missing UI file");
            }
        }
        Ok(())
    }

    fn inspect_runtime_part_inner(&mut self, dir: &Path, part: &str) -> Result<RuntimePartState> {
        ensure!(matches!(part, "node" | "git"));
        if !dir.try_exists()? && !dir.is_symlink() {
            return Ok(RuntimePartState::Missing);
        }
        let mut allowed = BTreeMap::new();
        let runtime_parts = if part == "node" { NODE_PARTS } else { GIT_PARTS };
        allowed.extend(runtime_parts.iter().map(|name| (name.to_string(), None)));
        #[cfg(target_os = "linux")]
        if part == "git" { allowed.extend(LINUX_PARTS.iter().map(|name| (name.to_string(), None))); }
        self.directory(dir)?;
        self.parts(dir, "", &allowed)?;
        let required: &[&str] = if part == "node" {
            #[cfg(unix)] { &["bin/node", "node.LICENSE"] }
            #[cfg(windows)] { &["node.exe", "node.LICENSE"] }
        } else {
            #[cfg(unix)] { &["git/COPYING", "git/bin/git", "git/bin/git-upload-pack", "git/bin/git-receive-pack"] }
            #[cfg(windows)] { &["git/LICENSE.txt", "git/bin/git.exe", "git/bin/libiconv-2.dll", "git/bin/libintl-8.dll", "git/bin/libpcre2-8-0.dll", "git/bin/libz-1.dll"] }
        };
        for name in required {
            if !self.0.contains_key(&dir.join(name)) {
                return Ok(RuntimePartState::IncompleteOwned);
            }
        }
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            let executable = dir.join(if part == "node" { "bin/node" } else { "git/bin/git" });
            if fs::metadata(executable)?.permissions().mode() & 0o111 == 0 {
                return Ok(RuntimePartState::IncompleteOwned);
            }
        }
        Ok(RuntimePartState::Complete)
    }

    fn runtime_part(&mut self, dir: &Path, part: &str) -> Result<()> {
        ensure!(
            self.inspect_runtime_part_inner(dir, part)? == RuntimePartState::Complete,
            "missing runtime component"
        );
        Ok(())
    }

    pub fn verify_runtime_part(dir: &Path, part: &str) -> Result<()> {
        ensure!(matches!(part, "node" | "git"));
        let mut plan = Self::default();
        plan.runtime_part(dir, part)
    }

    pub fn inspect_runtime_part(dir: &Path, part: &str) -> Result<RuntimePartState> {
        let mut plan = Self::default();
        plan.inspect_runtime_part_inner(dir, part)
    }

    fn parts(
        &mut self,
        dir: &Path,
        prefix: &str,
        allowed: &BTreeMap<String, Option<String>>,
    ) -> Result<()> {
        for item in fs::read_dir(dir)? {
            let item = item?;
            let path = item.path();
            let name = format!("{prefix}{}", item.file_name().to_str().context("filename")?);
            if let Some(hash) = allowed.get(&name) {
                #[cfg(unix)]
                if path.is_symlink()
                    && matches!(
                        name.as_str(),
                        "git/bin/git-upload-pack" | "git/bin/git-receive-pack"
                    )
                {
                    ensure!(fs::read_link(&path)?.as_os_str() == "git");
                    paths::plain(&dir.join("git"), false)?;
                    self.0.insert(path, Item::GitHelper);
                    continue;
                }
                self.file(&path)?;
                if let Some(hash) = hash {
                    ensure!(digest(&path)? == *hash);
                }
            } else {
                let next = format!("{name}/");
                ensure!(
                    allowed.keys().any(|key| key.starts_with(&next)),
                    "unknown release content"
                );
                self.directory(&path)?;
                self.parts(&path, &next, allowed)?;
            }
        }
        Ok(())
    }

    pub(super) fn scan(root: &Path) -> Result<Self> {
        paths::plain(root, true)?;
        let mut plan = Self::default();
        let mut migration = None;
        for item in fs::read_dir(root)? {
            let item = item?;
            let path = item.path();
            match item.file_name().to_str().context("filename")? {
                "bin" => {
                    plan.directory(&path)?;
                    for file in fs::read_dir(&path)? {
                        let file = file?.path();
                        ensure!(file == internal(root));
                        plan.file(&file)?;
                        repair::direct_release(
                            &dunce::canonicalize(root)?,
                            &paths::read_launcher(&file)?,
                        )?;
                    }
                }
                "cache" => {
                    plan.directory(&path)?;
                    for file in fs::read_dir(&path)? {
                        let file = file?;
                        let path = file.path();
                        plan.file(&path)?;
                        let name = file.file_name();
                        let name = name.to_str().context("cache filename")?;
                        let hash = name
                            .strip_suffix(".tar.gz")
                            .or_else(|| name.strip_suffix(".zip"))
                            .context("archive")?;
                        ensure!(is_valid_sha256(hash) && digest(&path)? == hash);
                    }
                }
                name if paths::release(name) => plan.release(root, &path)?,
                "runtime" => {
                    plan.directory(&path)?;
                    for entry in fs::read_dir(&path)? {
                        let entry = entry?;
                        let name = entry.file_name();
                        let name = name.to_str().context("runtime name")?;
                        let (part, hash) = if let Some(hash) = name.strip_prefix("node.") {
                            ("node", hash)
                        } else if let Some(hash) = name.strip_prefix("git.") {
                            ("git", hash)
                        } else {
                            anyhow::bail!("unknown runtime content")
                        };
                        ensure!(is_valid_sha256(hash));
                        plan.runtime_part(&entry.path(), part)?;
                    }
                }
                "v2-migrated.json" => {
                    let v = json(&path)?;
                    ensure!(
                        v["schema_version"] == 1
                            && v["release"].as_str().is_some_and(paths::release)
                            && v["release_plan_id"].is_string()
                    );
                    migration = Some(v);
                    plan.file(&path)?;
                }
                "launcher-migrated-v1" => {
                    ensure!(paths::plain(&path, false)?.len() == 0);
                    plan.file(&path)?;
                }
                "gui-update-state.json" => {
                    let v = json(&path)?;
                    ensure!(
                        v["schema_version"] == 1
                            && v["transaction_id"].is_string()
                            && v["target_path"].is_string()
                            && v["finished_at"].is_string()
                            && matches!(v["state"].as_str(), Some("committed" | "rolled_back"))
                    );
                    plan.file(&path)?;
                }
                // Full transaction evidence was validated by repair::inspect under both locks.
                "update-state.json" => plan.file(&path)?,
                DB
                | "update.lock.sqlite-journal"
                | "update.lock.sqlite-wal"
                | "update.lock.sqlite-shm" => {
                    paths::plain(&path, false)?;
                }
                _ => anyhow::bail!("unknown installation content: {:?}", item.file_name()),
            }
        }
        // Check after enumeration so only evidence verified by release() counts.
        if let Some(marker) = migration {
            let dir = root.join(marker["release"].as_str().context("migration target")?);
            let receipt = dir.join("release-v2.json");
            ensure!(
                plan.0.contains_key(&receipt)
                    && plan.0.contains_key(&dir.join("ui/ui-manifest.json"))
            );
            ensure!(json(&receipt)?["release_plan_id"] == marker["release_plan_id"]);
        }
        Ok(plan)
    }

    pub(super) fn remove(self, root: &Path) -> Result<()> {
        // Descendants sort after their parents. Never enumerate new children
        // while deleting, and refuse a replaced ancestor before each unlink.
        for (path, item) in self.0.into_iter().rev() {
            for ancestor in path.ancestors().skip(1).take_while(|p| p.starts_with(root)) {
                paths::plain(ancestor, true)?;
            }
            match item {
                Item::Directory => fs::remove_dir(path)?,
                Item::File(size, modified) => {
                    let meta = paths::plain(&path, false)?;
                    ensure!(meta.len() == size && meta.modified()? == modified);
                    fs::remove_file(path)?;
                }
                Item::GitHelper => {
                    ensure!(fs::read_link(&path)?.as_os_str() == "git");
                    fs::remove_file(path)?;
                }
            }
        }
        Ok(())
    }
}

pub(crate) fn verify_runtime_part(dir: &Path, part: &str) -> Result<()> {
    Plan::verify_runtime_part(dir, part)
}

pub(crate) fn inspect_runtime_part(dir: &Path, part: &str) -> Result<RuntimePartState> {
    Plan::inspect_runtime_part(dir, part)
}

pub fn internal(root: &Path) -> PathBuf {
    root.join(if cfg!(windows) {
        "bin/qbase.cmd"
    } else {
        "bin/qbase"
    })
}

pub(crate) fn platform(os: &str, arch: &str) -> Result<&'static str> {
    crate::platform::platform_key(os, arch)
        .map_err(|_| anyhow::anyhow!("暂不支持在 {os} ({arch}) 上安装本地服务"))
}
pub(super) fn is_valid_sha256(s: &str) -> bool {
    crate::platform::is_valid_sha256(s)
}
