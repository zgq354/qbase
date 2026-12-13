#!/bin/sh
set -eu
umask 077

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x64 ;;
  Darwin-arm64) platform=darwin-arm64 ;;
  *) echo 'Unsupported qbase preview platform' >&2; exit 1 ;;
esac
source_dir=${1:-}
root="$HOME/.local/share/qbase/preview"
bin="$HOME/.local/bin"
mkdir -p "$root/cache" "$bin"
if [ -L "$bin/qbase" ] || { [ -e "$bin/qbase" ] && ! grep -q '^# qbase-preview$' "$bin/qbase"; }; then
  echo "Refusing to replace an unmanaged $bin/qbase" >&2
  exit 1
fi
stage=$(mktemp -d "$root/release.XXXXXXXX")
launcher=$(mktemp "$bin/.qbase.XXXXXXXX")
trap 'rm -f "$launcher"; if [ -n "$stage" ]; then rm -rf "$stage"; fi' EXIT
trap 'exit 1' HUP INT TERM

fetch() {
  if [ -n "$source_dir" ]; then
    cp "$source_dir/$1" "$2"
  else
    curl --proto '=https' -fsS --retry 2 --connect-timeout 15 -o "$2" "https://dl-qbase.zgq.me/$1"
  fi
}

sha() {
  if command -v sha256sum >/dev/null; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d ' ' -f 1
}

manifest="$stage/preview.json"
fetch channels/preview.json "$manifest"
grep -qx '  "schema_version": 1,' "$manifest"
grep -qx '  "channel": "preview",' "$manifest"
for part in node git cli; do
  hash=$(sed -n "s/^  \"$platform-$part\": \"\([0-9a-f]*\)\",\{0,1\}$/\1/p" "$manifest")
  case "$hash" in *[!0-9a-f]*) echo "Ambiguous preview digest: $part" >&2; exit 1 ;; esac
  [ "${#hash}" = 64 ] || { echo "Invalid preview digest: $part" >&2; exit 1; }
  archive="$root/cache/$hash.tar.gz"
  if [ ! -f "$archive" ] || [ "$(sha "$archive")" != "$hash" ]; then
    fetch "objects/$hash.tar.gz" "$stage/download"
    [ "$(sha "$stage/download")" = "$hash" ] || { echo "$part SHA-256 mismatch" >&2; exit 1; }
    mv "$stage/download" "$archive"
  fi
  tar -xzf "$archive" -C "$stage"
done
unset NODE_OPTIONS NODE_PATH
actual=$("$stage/bin/node" "$stage/cli.mjs" --version)
expected=$(sed -n 's/^  "version": "\([a-zA-Z0-9.-]*\)",$/\1/p' "$manifest")
[ "$actual" = "qbase $expected" ] || { echo 'Version mismatch' >&2; exit 1; }
QBASE_DATA_HOME="$stage/probe/data" "$stage/bin/node" "$stage/cli.mjs" init "$stage/probe/vault" --json >/dev/null
rm -rf "$stage/probe"
cat > "$launcher" <<EOF
#!/bin/sh
# qbase-preview
dir="\$HOME/.local/share/qbase/preview/${stage##*/}"
exec "\$dir/bin/node" "\$dir/cli.mjs" "\$@"
EOF
chmod 755 "$launcher"
stage=''
mv -f "$launcher" "$bin/qbase"
echo "$actual installed: $bin/qbase"
case ":$PATH:" in *":$bin:"*) ;; *) echo 'Add to PATH: export PATH="$HOME/.local/bin:$PATH"' ;; esac
