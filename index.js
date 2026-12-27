// 模拟 Chrome 浏览器 TLS 指纹，降低被 Cloudflare 指纹识别的概率
if (typeof __gopeed_setFingerprint === 'function') {
  try { __gopeed_setFingerprint('chrome'); } catch (_) {}
}

function throwUserError(msg) {
  // MessageError 会弹到 Gopeed 界面；普通 Error 只进日志
  if (typeof MessageError === "function") throw new MessageError(msg);
  throw new Error(msg);
}

function swapHost(u, host) {
  return u.replace(/^(https?:\/\/)[^/]+/i, "$1" + host);
}

// 页面抓取回退链：主站被 Cloudflare 拦截时依次尝试。
// cookie: 是否随请求发送页面 Cookie（只发给 missav 家族站点，不给第三方代理/存档）。
// 注意：missav.com / thisav.com 对视频路径返回姊妹站首页软 200，不列入。
// m3u8/UUID 由视频本身决定，与页面域名无关，因此镜像页提取结果一致。
var PAGE_FALLBACKS = [
  { name: "missav.ws", url: function (u) { return u; }, cookie: true },
  { name: "missav.ai", url: function (u) { return swapHost(u, "missav.ai"); }, cookie: true },
  { name: "thisav2.com", url: function (u) { return swapHost(u, "thisav2.com"); }, cookie: true },
  {
    name: "allorigins",
    url: function (u) { return "https://api.allorigins.win/raw?url=" + encodeURIComponent(u); },
    cookie: false,
  },
  {
    name: "web.archive.org",
    url: function (u) { return "https://web.archive.org/web/2/" + u; },
    cookie: false,
  },
];

gopeed.events.onResolve(async function (ctx) {
  const ua = (gopeed.settings && gopeed.settings.ua) ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
  const cookie = (gopeed.settings && gopeed.settings.cookie) || "";
  // 页面 Cookie（可选）：用于通过 missav.ws 的 Cloudflare。
  // 注意 cf_clearance 绑定获取时的浏览器 User-Agent + IP + TLS 指纹，
  // Gopeed 的 User-Agent 设置必须与浏览器完全一致，且两者走相同网络/代理出口。
  const cookieValue = cookie ? cookie.replace(/^Cookie:\s*/i, "").trim() : "";
  // CDN Cookie（可选）：仅当 CDN 请求 403 时才需要，取自 surrit.com。
  // missav.ws 的页面 Cookie 与 CDN 域名不通用，跨域附带无效 Cookie 反而可能触发 403。
  const cdnCookie = ((gopeed.settings && gopeed.settings.cdnCookie) || "")
    .replace(/^Cookie:\s*/i, "")
    .trim();

  if (!cookieValue) {
    gopeed.logger.warn("[missav] No page cookie configured. Trying without it first; if the page fetch returns 403, paste missav.ws cookies into the Website Cookie setting.");
  } else {
    const names = cookieValue
      .split(";")
      .map(function (s) { return s.split("=")[0].trim(); })
      .filter(Boolean);
    gopeed.logger.info("[missav] Page cookie keys present: " + names.join(", "));
    if (names.indexOf("cf_clearance") === -1) {
      gopeed.logger.warn("[missav] Page cookie has no cf_clearance; it may not pass Cloudflare. Copy the full Cookie header from DevTools after passing the challenge.");
    }
  }

  const pageUrl = ctx.req.url;
  let pageOrigin = "https://missav.ws";
  try { pageOrigin = new URL(pageUrl).origin; } catch (_) {}

  const pageHeaders = {
    "User-Agent": ua,
    "Referer": pageOrigin + "/",    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Connection": "keep-alive",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Sec-Ch-Ua": '"Chromium";v="124", "Google Chrome";v="124", "Not.A.Brand";v="99"',
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": '"Windows"',
  };
  if (cookieValue) pageHeaders["Cookie"] = cookieValue;

  gopeed.logger.info("[missav] Resolving URL: " + pageUrl);

  // 1. Fetch the video page HTML with automatic fallbacks.
  //    每个源都做"有效视频页"校验：Cloudflare 挑战页（200 状态）与姊妹站
  //    首页软 200 都要跳过，避免把错误页面拿去做无意义的提取。
  let html = null;
  const sourceResults = [];
  for (let i = 0; i < PAGE_FALLBACKS.length; i++) {
    const fb = PAGE_FALLBACKS[i];
    const tryUrl = fb.url(pageUrl);
    const headers = {};
    for (const k in pageHeaders) headers[k] = pageHeaders[k];
    if (!fb.cookie) delete headers["Cookie"];
    try {
      const resp = await fetch(tryUrl, { headers: headers });
      gopeed.logger.info("[missav] Page try #" + (i + 1) + " (" + fb.name + ") status: " + resp.status);
      if (!resp.ok) {
        sourceResults.push(fb.name + ": HTTP " + resp.status);
        continue;
      }
      const text = await resp.text();
      const title = (text.match(/<title>([\s\S]*?)<\/title>/i) || ["", ""])[1].trim();
      if (/just a moment|attention required|verify you are human|checking your browser/i.test(title)) {
        sourceResults.push(fb.name + ": HTTP " + resp.status + " (Cloudflare challenge page)");
        gopeed.logger.warn("[missav] " + fb.name + " served a challenge page with HTTP 200, skipping");
        continue;
      }
      if (!extractM3u8(text) && extractUuids(text).length === 0) {
        sourceResults.push(fb.name + ": HTTP " + resp.status + " (200 but no video data, title: \"" + title.slice(0, 60) + "\")");
        gopeed.logger.warn("[missav] " + fb.name + " returned HTTP 200 but the page has no video data (probably a homepage or interstitial), skipping. Title: " + title);
        continue;
      }
      html = text;
      sourceResults.push(fb.name + ": OK");
      if (i > 0) gopeed.logger.info("[missav] Page fetched via fallback: " + fb.name);
      break;
    } catch (err) {
      gopeed.logger.warn("[missav] Page try #" + (i + 1) + " (" + fb.name + ") network error: " + err.message);
      sourceResults.push(fb.name + ": network error (" + err.message + ")");
      continue;
    }
  }

  if (!html) {
    throwUserError(
      "Failed to fetch the video page from all sources [" + sourceResults.join("; ") + "]. " +
      "Recommended (always works): play the video in your browser, open DevTools > Network, filter 'm3u8', copy the playlist URL (https://surrit.com/...) and paste it directly into Gopeed — the extension detects m3u8/CDN links and starts the HLS download without any page access. " +
      "To fix page access instead: set User-Agent EXACTLY to your browser's (navigator.userAgent) and paste the full missav.ws Cookie header after passing the challenge; Cloudflare binds cf_clearance to the exact UA and IP, so Gopeed must also use the same network/proxy as your browser."
    );
  }
  gopeed.logger.info("[missav] Page HTML length: " + html.length);

  // 2. Extract the m3u8 URL (packed JS) plus UUID fallbacks from the HTML.
  const m3u8Url = extractM3u8(html);
  const uuids = extractUuids(html);
  if (!m3u8Url && uuids.length === 0) {
    gopeed.logger.error("[missav] Could not extract m3u8 URL or UUID from page HTML");
    throwUserError("Could not extract m3u8 URL from page HTML");
  }
  if (m3u8Url) {
    gopeed.logger.info("[missav] Extracted m3u8 URL: " + m3u8Url);
  }
  if (uuids.length > 0) {
    gopeed.logger.info("[missav] Extracted UUID(s): " + uuids.join(", "));
  }

  // 3. HLS 请求头：仿冒 missav.ws 页面播放器发出的跨站 fetch。
  //    surrit.com 的 WAF 依据 Sec-Fetch-Site: cross-site 放行，因此不要改成
  //    Sec-Fetch-Site: none（会被当作"直接访问"拦截而返回 403）。
  const hlsHeaders = {
    "User-Agent": ua,
    "Referer": pageUrl,
    "Origin": pageOrigin,
    "Accept": "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Connection": "keep-alive",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "cross-site",
  };
  if (cdnCookie) hlsHeaders["Cookie"] = cdnCookie;

  // 4. 生成候选 m3u8 地址并逐个探测：主域名失败时自动回退到
  //    c.surrit.com（新旧片常见）、surrit.mrstcdn.store（绕 WAF 镜像）、
  //    同族 CDN（nineyu.com / fourhoi.com 及 .store）以及 UUID 主清单。
  const candidates = buildCandidates(m3u8Url, uuids);
  gopeed.logger.info("[missav] Probing " + candidates.length + " m3u8 candidate(s)");

  let workingUrl = null;
  let workingBody = null;
  let lastStatus = 0;
  let lastUrl = "";
  for (let i = 0; i < candidates.length && i < 20; i++) {
    const cand = candidates[i];
    const r = await probeM3u8(cand, hlsHeaders);
    if (r.ok) {
      workingUrl = cand;
      workingBody = r.body;
      break;
    }
    lastStatus = r.status;
    lastUrl = cand;
  }

  if (!workingUrl) {
    const hint = lastStatus === 403
      ? "The CDN returned 403 for every candidate and is blocking this client/IP. Set the 'CDN Cookie' setting with surrit.com Cloudflare cookies (cf_clearance / __cf_bm from DevTools), make sure the User-Agent setting exactly matches your browser, and run Gopeed on the same network/proxy as your browser."
      : lastStatus === 404
        ? "Every candidate playlist returned 404; the video may have been removed or the page layout changed."
        : "Network error reaching the CDN host(s). Check connectivity.";
    throwUserError(
      "No working m3u8 (last HTTP " + (lastStatus || "error") + " on " + lastUrl + "). " + hint
    );
  }
  gopeed.logger.info("[missav] Working m3u8: " + workingUrl);

  // 5. 若拿到的是主清单（playlist.m3u8，含 #EXT-X-STREAM-INF），
  //    按「质量」设置挑选变体清单，避免依赖下载器对嵌套播放列表的支持。
  //    质量设置见 manifest.json：best（默认，最高码率）/ lowest / 具体画质（1080p、720p …）。
  if (workingBody && workingBody.indexOf("#EXT-X-STREAM-INF") !== -1) {
    const quality = ((gopeed.settings && gopeed.settings.quality) || "best").toLowerCase();
    const variant = pickVariant(workingBody, workingUrl, quality);
    if (variant) {
      gopeed.logger.info(
        "[missav] Master playlist -> quality \"" + quality + "\" (" +
          (variant.label || variant.height + "p?" ) + ", " + variant.bandwidth + " bps) -> " + variant.url
      );
      workingUrl = variant.url;
    }
  }

  // 6. Derive a file name from the page <title>.
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const rawTitle = titleMatch ? titleMatch[1].trim() : "missav-video";
  const safeTitle = rawTitle.replace(/[\\/:*?"<>|]/g, "_") || "missav-video";

  // 7. Return the HLS stream as a single downloadable file.
  //    Gopeed 的原生 HLS 下载器会拉取 m3u8 与全部 TS 分片并合并为单个文件，
  //    req.extra.header 会透传到 playlist / segment / key 的每一个请求。
  ctx.res = {
    name: safeTitle,
    size: 0,
    range: false,
    files: [
      {
        name: safeTitle + ".mp4",
        path: "",
        req: {
          url: workingUrl,
          method: "GET",
          extra: {
            header: hlsHeaders,
          },
        },
      },
    ],
  };
});

/**
 * Extract the m3u8 playlist URL from missav.ws page HTML.
 * Strategies:
 *   1. yt-dlp style packed split ("m3u8| ... |playlist|source", reverse-join).
 *   1.5 Generic Dean Edwards packer decoder over every packed script,
 *       then scan the decoded code for a literal .m3u8 URL.
 *   2. unofficial-api-for-missav regex /'m3u8(.*?)video/, reverse parts.
 *   3. Direct .m3u8 URL scan (with Wayback prefix cleanup).
 */
function extractM3u8(html) {
  // ---- Strategy 1: yt-dlp style ----
  const START = "m3u8|";
  const END = "|playlist|source";
  const si = html.indexOf(START);
  const ei = html.indexOf(END);
  if (si !== -1 && ei !== -1 && ei > si + START.length) {
    const segment = html.substring(si + START.length, ei);
    const parts = segment.split("|");
    const videoIndex = parts.indexOf("video");
    if (videoIndex > 0 && videoIndex + 1 < parts.length) {
      const protocol = parts[videoIndex - 1];
      const videoFormat = parts[videoIndex + 1];
      const m3u8Path = parts.slice(0, 5).reverse().join("-");
      const basePath = parts.slice(5, videoIndex - 1).reverse().join(".");
      if (/^https?$/.test(protocol) && basePath.indexOf(".") !== -1) {
        return (
          protocol +
          "://" +
          basePath +
          "/" +
          m3u8Path +
          "/" +
          videoFormat +
          "/" +
          parts[videoIndex] +
          ".m3u8"
        );
      }
    }
  }

  // ---- Strategy 1.5: generic packed-script decoder ----
  const decoded = unpackPackedScripts(html);
  if (decoded) {
    const m = decoded.match(/https?:\/\/[^\s"'<>]+\.m3u8/);
    if (m) return cleanM3u8Url(m[0]);
  }

  // ---- Strategy 2: unofficial-api style ----
  const m2 = html.match(/'m3u8([\s\S]*?)video/);
  if (m2) {
    const parts = m2[1].split("|").reverse();
    if (parts.length >= 9) {
      return (
        parts[1] +
        "://" +
        parts[2] +
        "." +
        parts[3] +
        "/" +
        parts[4] +
        "-" +
        parts[5] +
        "-" +
        parts[6] +
        "-" +
        parts[7] +
        "-" +
        parts[8] +
        "/playlist.m3u8"
      );
    }
  }

  // ---- Strategy 3: direct .m3u8 URL scan ----
  const m3 = html.match(/https?:\/\/[^\s"'<>]+\.m3u8/);
  if (m3) {
    return cleanM3u8Url(m3[0]);
  }

  return null;
}

/** 剥离 Wayback 存档前缀（web.archive.org/web/<ts>/<真实URL>），还原真实地址。 */
function cleanM3u8Url(u) {
  return u
    .replace(/\\\//g, "/")
    .replace(/[\s\S]*(?=https?:\/\/)/, "");
}

/**
 * 通用 Dean Edwards packer 解码：找到页内所有
 * eval(function(p,a,c,k,e,d){...}('PAYLOAD',BASE,COUNT,'k|k|...'.split('|'),0,{}))
 * 并解码还原源码，拼接返回（无匹配时返回 null）。
 * 不依赖 missav 特定的 token 布局，页面改版时仍能提取。
 */
function unpackPackedScripts(html) {
  const re = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\(\s*(['"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])([\s\S]*?)\5\.split\(\s*(['"])\|\7\s*\)/g;
  let out = "";
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      out += "\n" + decodePacked(m[2], parseInt(m[3], 10), parseInt(m[4], 10), m[6]);
    } catch (_) {}
  }
  return out ? out : null;
}

function decodePacked(p, a, c, k) {
  const words = k.split("|");
  // e(n)：标准 packer 的 base-N 编码（0-9a-zA-Z，>35 用 +29 的 ASCII 字符）
  function e(n) {
    let s = "";
    do {
      const r = n % a;
      s = (r > 35 ? String.fromCharCode(r + 29) : r.toString(36)) + s;
      n = Math.floor(n / a);
    } while (n > 0);
    return s;
  }
  const map = {};
  for (let i = c - 1; i >= 0; i--) {
    if (words[i]) map[e(i)] = words[i];
  }
  return p.replace(/\b\w+\b/g, function (w) {
    return Object.prototype.hasOwnProperty.call(map, w) ? map[w] : w;
  });
}

/**
 * 从 HTML 中提取视频 UUID（8-4-4-4-12 格式），用于构造 playlist.m3u8 兜底地址。
 * 优先级：host/{uuid}/seek/ 播放进度预取地址 > m3u8/CDN 上下文附近的 UUID > 任意 UUID。
 */
function extractUuids(html) {
  const out = [];
  const seen = {};
  const UUID_RE = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
  const add = function (u) {
    if (!u) return;
    u = u.toLowerCase();
    if (!seen[u] && out.length < 5) {
      seen[u] = 1;
      out.push(u);
    }
  };

  // 1) host/{uuid}/seek/（播放器时间线预取，最可靠）
  const seekRe = new RegExp("(?:https?:)?//[^\\s\"'<>\\\\]+/(" + UUID_RE + ")/seek/", "gi");
  let m;
  while ((m = seekRe.exec(html)) !== null) add(m[1]);

  // 2) m3u8 / surrit / nineyu / fourhoi 上下文附近的 UUID
  const ctxRe = new RegExp("(?:m3u8|surrit|nineyu|fourhoi)[^a-z0-9]{0,80}(" + UUID_RE + ")", "gi");
  while ((m = ctxRe.exec(html)) !== null) add(m[1]);

  // 3) 页面内任意 UUID
  const anyRe = new RegExp("\\b(" + UUID_RE + ")\\b", "gi");
  while ((m = anyRe.exec(html)) !== null) add(m[1]);

  return out;
}

/**
 * 构建候选 m3u8 地址（按优先级排序）：
 *   1. 页面提取出的原始地址
 *   2. c.<host> / 去掉 c. 前缀（surrit 与 c.surrit 新旧片互有分布）
 *   3. surrit.mrstcdn.store（社区维护的绕 WAF 镜像）
 *   4. 同族 CDN：surrit/nineyu/fourhoi × com/store
 *   5. 由 UUID 构造的 playlist.m3u8 主清单
 */
function buildCandidates(m3u8Url, uuids) {
  const list = [];
  const push = function (u) {
    if (u && list.indexOf(u) === -1) list.push(u);
  };

  if (m3u8Url) {
    const m = m3u8Url.match(/^(https?:\/\/)([^/]+)(\/[\s\S]*)$/i);
    if (m) {
      push(m3u8Url);
      const scheme = m[1];
      const host = m[2].toLowerCase();
      const path = m[3];
      const hosts = [];
      const seenHost = {};
      const addHost = function (h) {
        h = (h || "").toLowerCase();
        if (h && !seenHost[h]) {
          seenHost[h] = 1;
          hosts.push(h);
        }
      };
      if (/^c\./.test(host)) {
        addHost(host.replace(/^c\./, ""));
      } else {
        addHost("c." + host);
      }
      if (/(^|\.)surrit\./.test(host)) {
        addHost("surrit.mrstcdn.store");
      }
      const brand = host.match(/^(?:c\.)?(surrit|nineyu|fourhoi)\.(com|store)$/);
      if (brand) {
        ["surrit", "nineyu", "fourhoi"].forEach(function (b) {
          ["com", "store"].forEach(function (t) {
            addHost(b + "." + t);
            addHost("c." + b + "." + t);
          });
        });
      }
      hosts.forEach(function (h) {
        push(scheme + h + path);
      });
    }
  }

  (uuids || []).slice(0, 3).forEach(function (uuid) {
    ["https://surrit.com/", "https://c.surrit.com/", "https://surrit.mrstcdn.store/"].forEach(
      function (base) {
        push(base + uuid + "/playlist.m3u8");
      }
    );
  });

  return list;
}

/**
 * 探测候选地址：GET 后校验返回体是否为 m3u8 文本。
 * 返回 { ok: true, body } 或 { ok: false, status }（status 0 表示网络错误）。
 */
async function probeM3u8(url, headers) {
  try {
    const resp = await fetch(url, { headers: headers });
    if (!resp.ok) {
      gopeed.logger.warn("[missav] candidate failed: HTTP " + resp.status + " " + url);
      return { ok: false, status: resp.status };
    }
    const body = await resp.text();
    if (body.indexOf("#EXTM3U") === -1) {
      gopeed.logger.warn("[missav] candidate is not an m3u8 body: " + url);
      return { ok: false, status: resp.status };
    }
    gopeed.logger.info("[missav] candidate OK: " + url);
    return { ok: true, body: body };
  } catch (err) {
    gopeed.logger.warn("[missav] candidate network error: " + url + " -> " + err.message);
    return { ok: false, status: 0 };
  }
}

/**
 * 从主清单解析全部变体（#EXT-X-STREAM-INF 行 + 紧随其后的变体 URI）。
 * 高度优先取 RESOLUTION 属性；URL 路径带画质段时（如 .../1080p/video.m3u8）
 * RESOLUTION 缺失也据此推 height。
 */
function parseVariants(masterBody, baseUrl) {
  const variants = [];
  const re = /#EXT-X-STREAM-INF:([^\r\n]*)\r?\n([^\r\n#][^\r\n]*)/g;
  let m;
  while ((m = re.exec(masterBody)) !== null) {
    const uri = resolveUrl(m[2].trim(), baseUrl);
    if (!uri) continue;
    const bwMatch = m[1].match(/BANDWIDTH=(\d+)/i);
    const resMatch = m[1].match(/RESOLUTION=(\d+)x(\d+)/i);
    const lbMatch = uri.match(/(?:^|\/)(\d{3,4})p(?:\/|\?|$)/i);
    let height = resMatch ? parseInt(resMatch[2], 10) : 0;
    if (!height && lbMatch) height = parseInt(lbMatch[1], 10);
    variants.push({
      url: uri,
      height: height,
      bandwidth: bwMatch ? parseInt(bwMatch[1], 10) : 0,
      label: height ? height + "p" : "",
    });
  }
  return variants;
}

/** 把画质设置归一成高度："1080p" -> 1080；无法解析返回 NaN。 */
function qualityToHeight(q) {
  const m = String(q || "").match(/^(\d{3,4})p?$/i);
  return m ? parseInt(m[1], 10) : NaN;
}

/**
 * 按「质量」设置从主清单挑选变体：
 *   best / 空 -> 最高码率（默认行为，与原 pickBestVariant 一致）；
 *   lowest -> 最低码率（missav playlist 的高度与码率通常正相关）；
 *   具体画质（如 1080p）-> 高度精确匹配，其次优先不低于目标的最小高度（更高画质），
 *   再次不高于目标的最大高度，最后才回退最高码率。
 * 返回变体对象 { url, height, bandwidth, label }；解析失败返回 null。
 */
function pickVariant(masterBody, baseUrl, quality) {
  const variants = parseVariants(masterBody, baseUrl);
  if (variants.length === 0) return null;
  const q = String(quality || "best").toLowerCase();

  function byBandwidth(list, wantMax) {
    let pick = list[0];
    for (let i = 1; i < list.length; i++) {
      if (wantMax ? list[i].bandwidth > pick.bandwidth : list[i].bandwidth < pick.bandwidth) {
        pick = list[i];
      }
    }
    return pick;
  }

  if (q === "lowest") return byBandwidth(variants, false);
  if (q !== "best") {
    const target = qualityToHeight(q);
    if (!isNaN(target)) {
      for (let i = 0; i < variants.length; i++) {
        if (variants[i].height === target) return variants[i];
      }
      let ceil = null;
      let floor = null;
      for (let i = 0; i < variants.length; i++) {
        const h = variants[i].height;
        if (!h) continue;
        if (h >= target && (!ceil || h < ceil.height)) ceil = variants[i];
        if (h <= target && (!floor || h > floor.height)) floor = variants[i];
      }
      if (ceil) return ceil;
      if (floor) return floor;
    }
  }
  return byBandwidth(variants, true);
}

/** 相对地址解析：优先使用 URL 基址解析，失败时手工拼接。 */
function resolveUrl(uri, base) {
  if (!uri) return null;
  if (/^https?:\/\//i.test(uri)) return uri;
  try {
    return new URL(uri, base).toString();
  } catch (_) {}
  if (uri.charAt(0) === "/") {
    const bm = base.match(/^(https?:\/\/[^/]+)/i);
    if (bm) return bm[1] + uri;
  }
  return null;
}

gopeed.events.onStart(function (ctx) {
  gopeed.logger.info("[missav] Download started: " + ctx.task.name);
});

gopeed.events.onError(function (ctx) {
  const msg = ctx.error && ctx.error.message ? ctx.error.message : String(ctx.error);
  gopeed.logger.error("[missav] Download error: " + ctx.task.name + " -> " + msg);
});
