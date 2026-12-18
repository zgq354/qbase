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
[ "$#" -le 1 ] || { echo 'Usage: install.sh [source_dir | --uninstall]' >&2; exit 2; }
source_dir=${1:-}
case "$source_dir" in
  --uninstall) ;;
  -*) echo "Unknown option: $source_dir" >&2; exit 2 ;;
esac
root="$HOME/.local/share/qbase/preview"
bin="$HOME/.local/bin"
[ ! -L "$root" ] || { echo "Refusing linked $root" >&2; exit 1; }
mkdir -p "$(dirname "$root")"
lock="$root.install.lock"
[ ! -L "$lock" ] && [ ! -L "$root/bin" ] || exit 1
exec 9>>"$lock"
perl -e 'open my $fh, ">>&=", 9 or die; flock($fh, 6) or die "Installation lock busy\n"'
internal="$root/bin/qbase"
owned() {
  perl -e '
    my ($path,$root,$external)=@ARGV;
    exit 1 if -l $path || !-f $path || ((stat $path)[2]&07777)!=0755 || -s $path>16384;
    open my $f,"<",$path or die;
    local $/; my $s=<$f>;
    $root =~ s/([\\\x22\x24\x60])/\\$1/g;
    for my $base ($root, "\$HOME/.local/share/qbase/preview") {
      exit 0 if $external && $s eq "#!/bin/sh\n# qbase-preview-forwarder\nexec \"$base/bin/qbase\" \"\$\@\"\n";
      exit 0 if $s =~ /dir=".*\/(release\.[a-zA-Z0-9_-]+)"/ &&
        $s eq "#!/bin/sh\n# qbase-preview\ndir=\"$base/$1\"\nexec \"\$dir/bin/node\" \"\$dir/cli.mjs\" \"\$\@\"\n";
    }
    exit 1;
  ' "$1" "$root" "$2"
}
active="$bin/qbase"
if [ -e "$internal" ] || [ -L "$internal" ]; then
  owned "$internal" 0 || exit 1
  active="$internal"
  [ "$source_dir" = --uninstall ] || { echo 'Managed installation detected. Use qbase update or --uninstall.' >&2; exit 1; }
elif [ -L "$active" ] || { [ -e "$active" ] && ! owned "$active" 1; }; then
  echo "Refusing to modify an unmanaged $active" >&2
  exit 1
fi
if [ "$source_dir" = --uninstall ]; then
  unset NODE_OPTIONS NODE_PATH
  # System Perl also works when the bundled Node or launcher is missing.
  perl -MJSON::PP -MCwd=abs_path - "$active" "$platform" "$root" <<'PERL'
use strict;
use warnings;
my ($launcher, $platform, $root) = @ARGV;
my $data = $ENV{QBASE_DATA_HOME} // "";
my $xdg = $ENV{XDG_DATA_HOME} // "";
s/^\s+|\s+$//g for ($data, $xdg);
$xdg = "$ENV{HOME}/.local/share" unless length $xdg;
$data = $platform eq "darwin-arm64" ? "$ENV{HOME}/Library/Application Support/qbase" : "$xdg/qbase" unless length $data;
if (-d $root && -d $data) {
  my $prefix = abs_path($root) . "/";
  die "Data home inside preview; refusing uninstall\n" if index(abs_path($data) . "/", $prefix) == 0;
}
if (-x $launcher) {
  my $child = fork();
  if (defined $child && !$child) {
    exec $launcher, "daemon", "stop";
    exit 1;
  }
  if ($child) {
    local $SIG{ALRM} = sub { kill "KILL", $child };
    alarm 8;
    waitpid($child, 0);
    alarm 0;
  }
}
my $info = "$data/runtime/daemon.json";
my $socket = "$data/runtime/daemon.sock";
die "Refusing linked runtime or daemon.json\n" if -l "$data/runtime" || -l $info;
if (lstat $info) {
  die "Invalid daemon.json\n" unless -f _;
  open my $fh, "<", $info or die "$info: $!";
  local $/;
  my $pid = decode_json(<$fh>)->{pid};
  die "Invalid daemon PID\n" unless defined $pid && $pid =~ /^[1-9][0-9]*\z/ && $pid <= 2147483647;
  if (kill(0, $pid) || !$!{ESRCH}) {
    die "Daemon PID $pid may still be running. Verify the process, then run kill -TERM $pid and retry.\n";
  }
  unlink $info or die "$info: $!";
} elsif (!$!{ENOENT}) {
  die "$info: $!";
}
if (lstat($socket) && -S _) {
  unlink $socket or die "$socket: $!";
}
PERL
  if owned "$bin/qbase" 1; then
    rm -f "$bin/qbase"
  fi
  rm -rf "$root"
  step '已卸载 qbase 程序，所有知识库与 backups/ 完整保留。如需重装，直接运行安装脚本。'
  exit 0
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
    echo 'Managed installation detected. Use qbase update (stop legacy daemon first). To reinstall, run --uninstall first.' >&2
    exit 1
  fi
else
  for item in "$root"/release.*; do
    if [ -d "$item" ] || [ -e "$root/update-state.json" ]; then
      echo '检测到残留受管安装，请先运行 --uninstall 清理后再重装。' >&2
      exit 1
    fi
  done
fi
mkdir -p "$root/bin" "$root/cache" "$bin"
stage=$(mktemp -d "$root/release.XXXXXXXX")
launcher=''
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
dir=$stage
target=$bin
if capabilities=$("$dir/bin/node" "$dir/cli.mjs" --distribution-capabilities 2>/dev/null) &&
   "$dir/bin/node" -e 'process.exit(JSON.parse(process.argv[1])?.internal_launcher === true ? 0 : 1)' "$capabilities" 2>/dev/null; then
  target="$root/bin"
fi
launcher=$(mktemp "$target/.qbase.XXXXXXXX")
cat > "$launcher" <<EOF
#!/bin/sh
# qbase-preview
dir="\$HOME/.local/share/qbase/preview/${stage##*/}"
exec "\$dir/bin/node" "\$dir/cli.mjs" "\$@"
EOF
chmod 755 "$launcher"
stage=''
if [ "$target" = "$root/bin" ]; then
  mv -f "$launcher" "$internal"
  launcher=$(mktemp "$bin/.qbase.XXXXXXXX")
  cat > "$launcher" <<'EOF'
#!/bin/sh
# qbase-preview-forwarder
exec "$HOME/.local/share/qbase/preview/bin/qbase" "$@"
EOF
  chmod 755 "$launcher"
fi
mv -f "$launcher" "$bin/qbase"
echo "$actual installed: $bin/qbase"
case ":$PATH:" in *":$bin:"*) ;; *) echo 'Add to PATH: export PATH="$HOME/.local/bin:$PATH"' ;; esac
