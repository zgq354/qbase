// Remove once all managed installations run shared_runtime_v1 (post-0.1.0-beta.1).
use std::collections::BTreeMap;

pub fn template(name: &str, path: &str, windows: bool) -> String {
    if windows {
        return format!("@\"%~dp0..\\{name}\\node.exe\" \"%~dp0..\\{name}\\cli.mjs\" %*\r\n");
    }
    format!("#!/bin/sh\n# qbase-managed\ndir=\"{path}\"\nexec \"$dir/bin/node\" \"$dir/cli.mjs\" \"$@\"\n")
}

pub(crate) fn matches_embedded(root: &std::path::Path, name: &str, text: &str) -> bool {
    let escaped = root
        .join(name)
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('$', "\\$")
        .replace('`', "\\`");
    let absolute = template(name, &escaped, cfg!(windows));
    if text == absolute {
        return true;
    }
    !cfg!(windows)
        && text == template(name, &format!("$HOME/.local/share/qbase/managed/{name}"), false)
}

pub(crate) fn extend_legacy_embedded_release_parts(
    allowed: &mut BTreeMap<String, Option<String>>,
    node_parts: &[&str],
    git_parts: &[&str],
    linux_parts: &[&str],
) {
    allowed.extend(
        node_parts
            .iter()
            .chain(git_parts)
            .chain(linux_parts)
            .map(|name| ((*name).to_owned(), None)),
    );
}
