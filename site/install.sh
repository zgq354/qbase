#!/bin/sh
set -eu
umask 077

step() {
  printf '[qbase] %s\n' "$1"
}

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
if [ -e "$bin/qbase" ]; then
  # Only migrate known check-only clients. Never evaluate launcher contents.
  unset NODE_OPTIONS NODE_PATH
  name=$(sed -n 's|^dir=".*/\(release\.[a-zA-Z0-9_-]*\)"$|\1|p' "$bin/qbase")
  old="$root/$name"
  if [ -z "$name" ] || [ -e "$old/install.json" ] || [ ! -f "$old/preview.json" ] ||
     ! { grep -Fxq "dir=\"$old\"" "$bin/qbase" || grep -Fxq "dir=\"\$HOME/.local/share/qbase/preview/$name\"" "$bin/qbase"; } ||
     ! help=$("$old/bin/node" "$old/cli.mjs" --help) ||
     [ "$(printf '%s\n' "$help" | grep 'qbase update')" != '  qbase update check [--json]' ]; then
    echo 'Managed installation detected. Use qbase update (stop legacy daemon first).' >&2
    exit 1
  fi
fi
stage=$(mktemp -d "$root/release.XXXXXXXX")
launcher=$(mktemp "$bin/.qbase.XXXXXXXX")
trap 'rm -f "$launcher"; if [ -n "$stage" ]; then rm -rf "$stage"; fi' EXIT
trap 'exit 1' HUP INT TERM

fetch() {
  key=$1
  dest=$2
  show_progress=${3:-0}
  if [ -n "$source_dir" ]; then
    cp "$source_dir/$key" "$dest"
  elif [ "$show_progress" = "1" ] && [ -t 2 ]; then
    curl --proto '=https' -f --progress-bar --retry 2 --connect-timeout 15 -o "$dest" "https://dl-qbase.zgq.me/$key"
  else
    curl --proto '=https' -fsS --retry 2 --connect-timeout 15 -o "$dest" "https://dl-qbase.zgq.me/$key"
  fi
}

sha() {
  if command -v sha256sum >/dev/null; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d ' ' -f 1
}

step "1/5 检测平台 ($platform) 并获取 preview 频道清单..."
manifest="$stage/preview.json"
fetch channels/preview.json "$manifest" 0
grep -qx '  "schema_version": 1,' "$manifest"
grep -qx '  "channel": "preview",' "$manifest"
expected=$(sed -n 's/^  "version": "\([a-zA-Z0-9.-]*\)",$/\1/p' "$manifest")
step "目标版本: qbase $expected"

idx=1
for part in node git cli; do
  idx=$((idx + 1))
  hash=$(sed -n "s/^  \"$platform-$part\": \"\([0-9a-f]*\)\",\{0,1\}$/\1/p" "$manifest")
  case "$hash" in *[!0-9a-f]*) echo "Ambiguous preview digest: $part" >&2; exit 1 ;; esac
  [ "${#hash}" = 64 ] || { echo "Invalid preview digest: $part" >&2; exit 1; }
  short_hash=$(printf '%s' "$hash" | cut -c 1-12)
  archive="$root/cache/$hash.tar.gz"
  if [ ! -f "$archive" ] || [ "$(sha "$archive")" != "$hash" ]; then
    step "$idx/5 下载组件 $part ($short_hash)..."
    fetch "objects/$hash.tar.gz" "$stage/download" 1
    [ "$(sha "$stage/download")" = "$hash" ] || { echo "$part SHA-256 mismatch" >&2; exit 1; }
    mv "$stage/download" "$archive"
    step "$idx/5 校验 $part SHA-256 通过，正在解压..."
  else
    step "$idx/5 命中本地缓存 $part ($short_hash)，正在解压..."
  fi
  tar -xzf "$archive" -C "$stage"
done

step "5/5 校验版本与离线初始化自检..."
unset NODE_OPTIONS NODE_PATH
actual=$("$stage/bin/node" "$stage/cli.mjs" --version)
[ "$actual" = "qbase $expected" ] || { echo 'Version mismatch' >&2; exit 1; }
QBASE_DATA_HOME="$stage/probe/data" "$stage/bin/node" "$stage/cli.mjs" init "$stage/probe/vault" --json >/dev/null
rm -rf "$stage/probe"
"$stage/bin/node" -e 'process.stdout.write(JSON.stringify({schema_version:1,install_kind:"managed",channel:"preview",install_root:process.argv[1]},null,2)+"\n")' "$root" > "$stage/install.json"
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
