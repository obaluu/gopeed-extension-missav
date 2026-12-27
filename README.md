gopeed-extension-missav
Gopeed 扩展：解析 missav.ws 视频页，交给 Gopeed 原生 HLS 下载器下载并合并为单个 MP4。支持 CDN 域名回退、镜像页面回退，以及直接粘贴 m3u8 下载。

两个入口
入口	匹配	用途
index.js	missav.ws 页面链接	自动解析页面 → 提取 m3u8 → 下载
m3u8.js	.m3u8 链接 / surrit.com 等 CDN 链接	手动粘贴：页面无法解析时的保底路径
工作原理
onResolve 抓取视频页 HTML（带浏览器 UA；Cookie 可选）。
页面抓取自动回退链（主站被 Cloudflare 拦时）： missav.ws → missav.ai → thisav2.com（同路径镜像）→ api.allorigins.win 公共代理 → web.archive.org 存档。 每个源都做有效视频页校验：200 状态的 Cloudflare 挑战页、姊妹站首页软 200（如 missav.com 返回 ThisAV 首页）都会被跳过并在日志中记录原因；Cookie 只随 missav 家族站点请求发送。 m3u8/UUID 由视频本身决定，与页面域名无关，镜像提取结果一致。
提取 m3u8，多策略兜底：yt-dlp 式 packed JS 拆解 → 通用 Dean Edwards packer 解码器（不依赖固定 token 布局，页面改版仍可用）→ unofficial-api 式正则 → 页面直链扫描（自动剥离 Wayback 前缀）→ UUID 兜底（{host}/{uuid}/seek/ 线索 → playlist.m3u8 主清单）。
CDN 候选探测，按序回退：原域名 → c.surrit.com → surrit.mrstcdn.store（绕 WAF 镜像）→ 同族 nineyu.com / fourhoi.com（含 .store）→ UUID 主清单，取第一个返回 #EXTM3U 的地址。
主清单按质量选流：解析 #EXT-X-STREAM-INF 变体，按「质量」设置挑选（默认最高码率，可指定 2160p/1440p/1080p/720p/480p/360p，缺失时取最接近的；不指定或无主清单时维持原最高码率行为），变体地址保留在命中的工作主机上。
返回 HLS 任务，extra.header（跨站仿冒头）透传给 HLS fetcher 应用于 playlist / 分片 / key 全部请求。
关键请求头（防 403）
surrit.com 的 WAF 封锁"直接访问"（Sec-Fetch-Site: none/navigate），但放行页面播放器发出的跨站子资源请求。HLS 请求固定携带：

代码块


Referer: <missav.ws 视频页地址>      Origin: https://missav.ws
Accept: */*      Sec-Fetch-Site: cross-site（empty / cors）
并启用 __gopeed_setFingerprint('chrome') 模拟 Chrome TLS 指纹。

设置
设置	说明
User-Agent	必须与复制 Cookie 的浏览器完全一致（cf_clearance 绑定 UA）。DevTools 控制台输入 navigator.userAgent 复制。
质量 Quality（下载时的分辨率选择）	主清单含多个画质变体时用来挑选。默认 Best (highest)（最高码率，等同原行为）；也可选 Lowest 或具体 2160p / 1440p / 1080p / 720p / 480p / 360p。精确高度命中时用对应变体；没有该高度时取“不低于目标的最小高度”（即更高或最接近的画质），仍没有则取“不高于目标的最大高度”，最后兜底为最高码率。missav.ws 页面入口与直接粘贴 m3u8 入口均生效。
Page Cookie（missav.ws，必选）	仅页面抓取 403 时需要。浏览器播放页通过人机验证后，DevTools > Network > 点击文档请求 > 复制完整 Cookie 请求头。注意 cf_clearance 同时绑定 IP：Gopeed 必须与浏览器走相同网络/代理出口。
CDN Cookie（surrit.com，可选）	通常留空即可（跨站请求头方案无需 Cookie）。仅当 HLS 请求 403 时，访问 
https://surrit.com
 通过 Cloudflare 后复制其 Cookie。missav.ws 的 Cookie 对 CDN 无效，跨域附带反而可能触发 403，因此两者分开。
页面 403 时的三条路
等自动回退：v1.2.0 起会自动尝试镜像/代理/存档，多数情况无需干预。
修 Cookie：按上表设置 Page Cookie + 完全一致的 UA + 相同网络出口。
手动粘贴 m3u8（保底，一定可行）：在浏览器里播放视频 → DevTools > Network → 过滤 m3u8 → 复制播放器加载的 
https://surrit.com/{uuid}/.../video.m3u8
 或 playlist.m3u8 → 粘贴到 Gopeed 新建任务。扩展识别 m3u8 / CDN 链接后自动配置跨站请求头、探测候选域名并选择最高码率，无需页面抓取。

安装
Gopeed → 扩展页 → 连点 5 次右上角url下载图标（桌面版）→ 选择本目录安装 → 粘贴 
https://missav.ws/...
 页面链接或 m3u8 链接创建任务。
