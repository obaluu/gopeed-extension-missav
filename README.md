# gopeed-extension-missav

Gopeed 扩展：解析 missav.ws 视频页，交给 Gopeed 原生 HLS 下载器下载并合并为单个 MP4。支持 CDN 域名回退、镜像页面回退，以及直接粘贴 m3u8 下载。

## 两个入口

| 入口 | 匹配 | 用途 |
| --- | --- | --- |
| `index.js` | `missav.ws` 页面链接 | 自动解析页面 → 提取 m3u8 → 下载 |
| `m3u8.js` | `.m3u8` 链接 / surrit.com 等 CDN 链接 | **手动粘贴**：页面无法解析时的保底路径 |



## 设置

| 设置 | 说明 |
| --- | --- |
| User-Agent | **必须与复制 Cookie 的浏览器完全一致**（`cf_clearance` 绑定 UA）。DevTools 控制台输入 `navigator.userAgent` 复制。 |
| 质量 Quality（下载时的分辨率选择） | 主清单含多个画质变体时用来挑选。默认 `Best (highest)`（最高码率，等同原行为）；也可选 `Lowest` 或具体 `2160p / 1440p / 1080p / 720p / 480p / 360p`。精确高度命中时用对应变体；没有该高度时取“不低于目标的最小高度”（即更高或最接近的画质），仍没有则取“不高于目标的最大高度”，最后兜底为最高码率。`missav.ws` 页面入口与直接粘贴 `m3u8` 入口均生效。 |
| Page Cookie（missav.ws，必选） | 仅页面抓取 403 时需要。浏览器播放页通过人机验证后，DevTools > Network > 点击文档请求 > 复制完整 Cookie 请求头。注意 `cf_clearance` 同时绑定 **IP**：Gopeed 必须与浏览器走相同网络/代理出口。 |
| CDN Cookie（surrit.com，可选） | 通常留空即可（跨站请求头方案无需 Cookie）。仅当 HLS 请求 403 时，访问 `https://surrit.com` 通过 Cloudflare 后复制其 Cookie。missav.ws 的 Cookie 对 CDN 无效，跨域附带反而可能触发 403，因此两者分开。 |

## 页面 403 时的三条路

1. **等自动回退**：v1.2.0 起会自动尝试镜像/代理/存档，多数情况无需干预。
2. **修 Cookie**：按上表设置 Page Cookie + 完全一致的 UA + 相同网络出口。
3. **手动粘贴 m3u8（保底，一定可行）**：在浏览器里播放视频 → DevTools > Network → 过滤 `m3u8` → 复制播放器加载的 `https://surrit.com/{uuid}/.../video.m3u8` 或 `playlist.m3u8` → 粘贴到 Gopeed 新建任务。扩展识别 m3u8 / CDN 链接后自动配置跨站请求头、探测候选域名并选择最高码率，无需页面抓取。



## 安装

Gopeed → 扩展页 → 连点 5 次url下载图标→ 选择本目录安装 → 粘贴 `https://missav.ws/...` 页面链接或 m3u8 链接创建任务。

暂时仅支持https://missav.ws/
