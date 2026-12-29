# 下载 qbase

版本：0.1.0-beta.2（preview） · 发布日期：2026-12-29

桌面端支持 macOS (Apple Silicon) 与 Windows (x64)，首次打开自动配置本地服务与命令行入口。Linux 及命令行用户可使用终端脚本。

## 桌面端安装包

### macOS · Apple Silicon (arm64) · 5.2 MB

已通过 Apple Developer ID 签名与公证

文件：`qbase-0.1.0-beta.2-arm64.dmg`

SHA-256：`cdabe860655c68b6f081b5690265efe20d7da2cb1ceef73e7bb1aa73a665e5a2`

校验命令：

```sh
shasum -a 256 qbase-0.1.0-beta.2-arm64.dmg
```

打开 .dmg 将 qbase 拖入「应用程序」，首次启动按引导自动安装本地服务与命令行入口。

- [官方直链（推荐）](https://dl-qbase.zgq.me/installers/preview/darwin-arm64/qbase-0.1.0-beta.2-arm64.dmg)（主下载源）
- [GitHub Releases 备源](https://github.com/zgq354/qbase/releases/download/v0.1.0-beta.2/qbase-0.1.0-beta.2-arm64.dmg)

### Windows · x64 (NSIS 安装包) · 4.2 MB

暂未签发代码签名，功能完整（详见下方安全与校验说明）

文件：`qbase-setup-0.1.0-beta.2.exe`

SHA-256：`1a47ada6f28615a412ac77185891d4c2cf496c091a237ab8f43cbe133f52db04`

校验命令：

```powershell
Get-FileHash -Algorithm SHA256 .\qbase-setup-0.1.0-beta.2.exe
```

双击安装器即可安装或覆盖更新；安装程序与运行数据独立存放，重装与升级均保留本地知识库。

- [官方直链（推荐）](https://dl-qbase.zgq.me/installers/preview/win32-x64/qbase-setup-0.1.0-beta.2.exe)（主下载源）
- [GitHub Releases 备源](https://github.com/zgq354/qbase/releases/download/v0.1.0-beta.2/qbase-setup-0.1.0-beta.2.exe)

## Windows 安全提示与校验

当前早期内测安装包尚未签发代码签名且初期下载量较少，浏览器下载与首次双击运行时可能先后触发 Microsoft Defender SmartScreen 保护提示，这是未签名新程序的常规信誉提示。下载后在 PowerShell 运行上方 `Get-FileHash -Algorithm SHA256` 命令，并确认结果与本页及 [SHA256SUMS.txt](https://github.com/zgq354/qbase/releases/download/v0.1.0-beta.2/SHA256SUMS.txt) 一致。

1. 浏览器拦截下载时点击「删除 ▾ → 保留 → 显示详细信息 → 仍然保留」。
2. 双击弹出「Windows 已保护你的电脑」时点击「更多信息 → 仍要运行」。

也可使用 PowerShell 脚本安装后运行 `qbase ui` (experimental) 打开浏览器工作台。

## 命令行安装

macOS / Linux：

```sh
curl -fsS https://qbase.zgq.me/install.sh -o qbase-install.sh && sh qbase-install.sh
```

Windows (PowerShell)：

```powershell
Invoke-WebRequest -UseBasicParsing https://qbase.zgq.me/install.ps1 -OutFile qbase-install.ps1
./qbase-install.ps1
```

## 发布信息与校验索引

- [GitHub Release v0.1.0-beta.2](https://github.com/zgq354/qbase/releases/tag/v0.1.0-beta.2)
- [SHA256SUMS.txt](https://github.com/zgq354/qbase/releases/download/v0.1.0-beta.2/SHA256SUMS.txt)
- [演进日志](https://qbase.zgq.me/changelog.md)
- [Preview 频道清单](https://dl-qbase.zgq.me/channels/v2/preview.json)
- [第三方组件源码索引](https://qbase.zgq.me/preview-sources.txt)
- [快速上手](https://qbase.zgq.me/quickstart.html)
