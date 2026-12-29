import type { Output, VideoErrorKind } from "../../../shared/video.mjs";
import type { Locale } from "../i18n.ts";

const zh = {
  badUrl: "请输入一条 YouTube 或哔哩哔哩视频链接。",
  badDownloadUrl: "请输入 YouTube、哔哩哔哩视频链接或 HTTP(S) 文件直链。",
  shortLink: "无法打开哔哩哔哩短链接。请粘贴原视频地址。",
  badBatch: (limit: number) => `每次可添加 1 至 ${limit} 条链接。`,
  queueFull: (limit: number) => `下载队列已满（最多 ${limit} 个任务）。`,
  cannotRetry: "只有失败或已取消的任务可以重试。",
  alreadyRetried: "该任务已重试成功。如需再次下载，请使用“重新下载”或重新添加链接。",
  recovering: "正在恢复文件，请稍后查看任务状态。",
  badQuality: "请选择有效的画质。",
  badOutput: "请选择有效的输出格式。",
  badAcceleration: "请选择有效的文件加速设置。",
  badRequestId: "请求标识格式无效。",
  requestConflict: "同一个请求标识不能用于不同的下载参数。",
  busy: "已有下载任务，请等当前任务结束。",
  closing: "下载服务正在关闭。",
  missingTools: "请安装 yt-dlp 和 FFmpeg，再重试。",
  missingCurl: "找不到 curl，无法下载文件直链。",
  storage: "无法写入任务目录。请检查磁盘空间和目录权限。",
  missingJob: "任务已过期或无法恢复。",
  missingFile: "文件已过期或无法读取。",
  forbidden: "此页面不能操作下载任务。",
  invalidJson: "请求必须使用 JSON 格式。",
  requestTooLarge: "请求内容太长。",
  emptyRequest: "请求内容为空。",
  malformedJson: "请求内容不是有效的 JSON 对象。",
  unreadableRequest: "无法读取请求内容，请重试。",
  failed: "视频下载失败。",
  fileFailed: "文件下载中断或失败，请重试。",
  fileWebpage: "这个链接打开的是网页。请复制文件的下载地址。",
  fileHttp: (status: number) => `服务器返回 HTTP ${status}，请检查文件链接。`,
  missingOutput: "下载器没有产出所选格式的完整文件。",
  unavailable: "视频不可用，可能已删除、设为私人或受地区限制。",
  restricted: "此视频需要登录或验证，无法下载。",
  live: "暂不支持下载正在进行的直播。",
  upcoming: "直播尚未开播，暂无法下载。",
  postLive: "回放处理中，请稍后重试。",
  format: "这个画质暂不可用，请换一个画质重试。",
  audioFormat: "此视频没有可下载的音频。",
  noCover: "此视频没有可下载的封面。",
  space: "下载所用磁盘的可用空间不足。请释放空间后重试。",
  size: "任务文件超过 2 GiB，下载已停止。",
  timeout: "下载超时，请稍后重试。",
  interrupted: "上次下载在服务关闭时中断。",
  previewFailed: "无法读取视频预览。请重试，或直接下载。",
  engineFailed: "无法检查下载工具，请重试。",
};

const en: typeof zh = {
  badUrl: "Enter a link to a single YouTube or Bilibili video.",
  badDownloadUrl: "Enter a YouTube or Bilibili video URL or a direct HTTP(S) file link.",
  shortLink: "Couldn’t open the Bilibili short link. Paste the original video URL.",
  badBatch: (limit: number) => `Add between 1 and ${limit} links at a time.`,
  queueFull: (limit: number) => `The download queue is full (up to ${limit} tasks).`,
  cannotRetry: "Only failed or canceled downloads can be retried.",
  alreadyRetried: "A retry of this download already succeeded. Use Download again to start a new copy.",
  recovering: "File recovery is in progress. Check the download again shortly.",
  badQuality: "Choose a valid video quality.",
  badOutput: "Choose a valid output format.",
  badAcceleration: "Choose a valid file acceleration setting.",
  badRequestId: "The request identifier is invalid.",
  requestConflict: "The same request identifier cannot be reused with different download settings.",
  busy: "Wait for the current download to finish.",
  closing: "The download service is shutting down.",
  missingTools: "Install yt-dlp and FFmpeg, then try again.",
  missingCurl: "Install curl to download direct file links.",
  storage: "The job folder could not be written. Check free space and folder permissions.",
  missingJob: "This job expired or could not be recovered.",
  missingFile: "The file expired or could not be read.",
  forbidden: "This page cannot access the download task.",
  invalidJson: "The request must use JSON.",
  requestTooLarge: "The request is too large.",
  emptyRequest: "The request body is empty.",
  malformedJson: "The request body is not a valid JSON object.",
  unreadableRequest: "The request body could not be read. Try again.",
  failed: "The video could not be downloaded.",
  fileFailed: "The file download failed or was interrupted. Try again.",
  fileWebpage: "This URL returned a webpage. Paste the direct file link.",
  fileHttp: (status: number) => `The server returned HTTP ${status}. Check the file link.`,
  missingOutput: "The downloader did not produce a complete file in the selected format.",
  unavailable:
    "The video is unavailable. It may have been removed, made private, or restricted in your region.",
  restricted: "This video requires sign-in or verification and can’t be downloaded.",
  live: "Live streams cannot be downloaded while they are in progress.",
  upcoming: "This live stream has not started yet.",
  postLive: "The replay is still processing. Try again later.",
  format: "This quality is unavailable. Try another quality.",
  audioFormat: "This video has no audio available to download.",
  noCover: "This video has no cover image available to download.",
  space: "The download disk is low on free space. Free up space and try again.",
  size: "The job exceeded 2 GiB, so the download stopped.",
  timeout: "The download timed out. Try again later.",
  interrupted: "The download was interrupted when the service stopped.",
  previewFailed: "Couldn’t preview this video. Try again or start the download directly.",
  engineFailed: "The download tools could not be checked. Try again.",
};

export function downloadMessages(locale: Locale) {
  return locale === "en" ? en : zh;
}

export function videoErrorMessage(kind: VideoErrorKind, locale: Locale, output?: Output): string {
  const messages = downloadMessages(locale);
  switch (kind) {
    case "live":
      return messages.live;
    case "upcoming":
      return messages.upcoming;
    case "post_live":
      return messages.postLive;
    case "restricted":
      return messages.restricted;
    case "unavailable":
      return messages.unavailable;
    case "format":
      return output === "mp3" ? messages.audioFormat : messages.format;
  }
}
