# 落片 · 开发说明

落片是桌面版（Electron）和命令行两种形态的视频与文件下载工具，支持单条 YouTube、哔哩哔哩视频和 HTTP(S) 文件直链。

## 目录

- `bin/luopian.mjs`、`cli/`：命令行入口、工具查找和文案。
- `shared/`：桌面版和命令行共用的链接解析、yt-dlp 参数和文件直链下载。
- `src/`：桌面版页面（TanStack Start + React）和本地接口 `src/routes/api/*`，下载逻辑在 `src/lib/downloader/`。
- `electron/`：桌面主进程和本地下载服务进程。
- `scripts/`：打包脚本、桌面包安全检查和全部测试（`*.test.mjs`）。

## 常用命令

- `npm test`、`npm run typecheck`、`npm run lint`：提交前都要通过。
- `npm run electron:dev`：构建并打开桌面版。
- `npm run build:desktop` 后运行 `node scripts/desktop-bundle-check.mjs dist/desktop`：检查桌面包有 CSP、没有外部脚本。
- `npm run dist:mac`、`npm run dist:win`：生成安装包，输出到 `release/`。
- `npm run cli:doctor`：检查 yt-dlp、ffmpeg、curl 和可选的 aria2c。

## 约定

- 网页版只展示项目说明，下载接口只在桌面版里可用。
- 行为改动要配测试。测试里用 Node 脚本（`.mjs`/`.cjs`）代替 yt-dlp 和 ffmpeg，通过 `LUOPIAN_YTDLP`、`LUOPIAN_FFMPEG` 指定，这样在 Windows 上也能运行。
- 不要提交 `dist/`、`release/` 或任何密钥。
