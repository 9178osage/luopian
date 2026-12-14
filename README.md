# 落片 · Luopian

在电脑本地下载 YouTube、哔哩哔哩视频，或普通文件直链的小工具。支持 Mac、Windows 桌面版和命令行。

---

## 一、安装桌面版

### 1. 先装下载依赖（只需装一次）

落片需要 `yt-dlp` 和 `ffmpeg` 来下载和处理视频。

**Mac（macOS 13 及以上）**

先安装 [Homebrew](https://brew.sh/)（装过可跳过），再打开「终端」运行：

```sh
brew install yt-dlp ffmpeg
```

**Windows（64 位）**

打开 PowerShell，依次运行：

```powershell
winget install -e --id yt-dlp.yt-dlp
winget install -e --id yt-dlp.FFmpeg
```

### 2. 安装并打开落片

- **Mac**：打开 `.dmg` 安装包，把「落片」拖进「应用程序」，再双击打开。
- **Windows**：双击 `落片 Setup` 开头的 `.exe` 安装包，按提示装好后，从「开始」菜单打开。

如果先打开了应用才装完依赖，点界面里的「重新检查」即可。

---

## 二、怎么使用

1. **粘贴链接**：把 YouTube 链接、哔哩哔哩链接、App 分享文案，或文件直链粘贴进输入框（一次可贴多条）。
2. **选择格式**：
   - 视频可选 **MP4 有声视频**、**MP4 无声视频**、**MP3 音频** 或 **封面图片**（MP4 可选「最高画质」或「最高 1080p」，封面统一保存为 JPG）。
   - 点「查看视频信息」后，也可以在预览卡片里直接点 **下载封面**。
   - 文件直链会自动保留原格式。
   - 点击 **加入下载队列** 开始下载。
3. **保存文件**：任务显示 **可以保存** 后，点击 **保存** 选择存放位置。

**小提示**

- 下载中断时，可在任务列表点 **继续下载** 或 **重试**。
- 下载好的文件先放在临时目录，程序会定期清理，记得及时点 **保存**。
- 暂不支持正在进行的直播（直播回放可以下载）。
- （可选）安装 `aria2` 后，勾选「优先用 aria2 加速大文件」可为支持分段的大文件直链加速。

---

## 三、命令行用法（可选）

适合习惯在终端直接下载的用户，默认保存到系统「下载」文件夹。

1. 安装 [Node.js](https://nodejs.org/en/download)（22.12 或更新版本），并确认已装好上面的 `yt-dlp` 和 `ffmpeg`。
2. 在项目目录打开终端，运行一次：

```sh
npm link
```

3. 检查工具是否就绪：

```sh
luopian doctor
```

4. 开始下载：

```sh
# 下载视频（默认有声 MP4、最高画质）
luopian "视频链接"

# 只下载 MP3 音频
luopian -f mp3 "视频链接"

# 只下载 JPG 封面图片
luopian -f cover "视频链接"

# 限制 1080p 并指定保存目录
luopian -q 1080 -o ./downloads "视频链接"

# 下载文件直链（保留原格式）
luopian "文件直链"
```

更多选项可运行 `luopian --help`，切换提示语言可运行 `luopian lang zh` 或 `luopian lang en`。

---

## 四、从源码运行或自行打包

如果你手里只有源码、没有现成安装包：

1. 安装 [Node.js](https://nodejs.org/en/download)（22.12 或更新版本），并先装好上面的 `yt-dlp` 和 `ffmpeg`。
2. 在项目目录打开终端，安装项目依赖：

```sh
npm ci
```

3. 按需要运行下面任意一条：

- **直接启动桌面版**：`npm run electron:dev`
- **生成 Mac 安装包**：`npm run dist:mac`
- **生成 Windows 安装包**：`npm run dist:win`

生成的安装包在项目的 `release/` 文件夹里。
