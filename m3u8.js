// 手动粘贴 m3u8 / CDN 链接的入口：
// 当 missav.ws 页面被 Cloudflare 拦截无法自动解析时，用户可以在浏览器里播放视频，
// 从 DevTools Network 面板复制 m3u8 地址（或 surrit.com 链接）直接粘贴到 Gopeed 创建任务。
// 本脚本为其配置正确的跨站请求头并自动选择最高码率变体。
// 注：Gopeed 扩展（goja）无 require，两个入口脚本各自独立，允许少量重复代码。

if (typeof __gopeed_setFingerprint === 'function') {
  try { __gopeed_setFingerprint('chrome'); } catch (_) {}
}

// surrit / nineyu / fourhoi 同族 CDN 与 mrstcdn 镜像
var FAMILY_HOST_RE = /(^|\.)(surrit|nineyu|fourhoi)\.(com|store)$|(^|\.)mrstcdn\.store$/i;
var UUID_PATH_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function throwUserError(msg) {
  if (typeof MessageError === "function") throw new MessageError(msg);
  throw new Error(msg);
}

gopeed.events.onResolve(async function (ctx) {
  const url = ctx.req.url;
  let origin = "https://surrit.com";
  let host = "";
  try {
    const u = new URL(url);
    origin = u.origin;
    host = u.hostname;
  } catch (_) {
    throwUserError("Invalid URL: " + url);
  }
  const family = FAMILY_HOST_RE.test(host);

  const ua = (gopeed.settings && gopeed.settings.ua) ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
  const cdnCookie = ((gopeed.settings && gopeed.settings.cdnCookie) || "")
    .replace(/^Cookie:\s*/i, "")
    .trim();

  const headers = {
    "User-Agent": ua,
    "Accept": "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Connection": "keep-alive",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
  };

  if (!family) {
    // 非 missav CDN 的通用 m3u8：直接交给 Gopeed 原生 HLS 下载器，不做探测。
    headers["Referer"] = origin + "/";
    headers["Sec-Fetch-Site"] = "same-origin";
    gopeed.logger.info("[missav] Generic m3u8 URL, handing to native HLS downloader: " + url);
    ctx.res = buildRes(url, headers, nameFromUrl(url));
    return;
  }

  // missav CDN 族：仿冒 missav.ws 页面播放器发出的跨站子资源请求。
  headers["Referer"] = "https://missav.ws/";
  headers["Origin"] = "https://missav.ws";
  headers["Sec-Fetch-Site"] = "cross-site";
  if (cdnCookie) headers["Cookie"] = cdnCookie;

  // 目录形式（如 https://surrit.com/{uuid}/）自动补 playlist.m3u8
  let target = url;
  if (url.indexOf(".m3u8") === -1) {
    target = url.replace(/\/+$/, "") + "/playlist.m3u8";
    gopeed.logger.info("[missav] Directory URL, probing playlist: " + target);
  }

  const candidates = buildCandidates(target, uuidsFromPath(target));
  gopeed.logger.info("[missav] Probing " + candidates.length + " m3u8 candidate(s)");

  let workingUrl = null;
  let workingBody = null;
  let lastStatus = 0;
  let lastUrl = "";
  for (let i = 0; i < candidates.length && i < 20; i++) {
    const cand = candidates[i];
    const r = await probeM3u8(cand, headers);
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
      ? "The CDN returned 403 for every candidate. It is blocking this client/IP: set CDN cookies (cf_clearance / __cf_bm from https://surrit.com DevTools) in the 'CDN Cookie' setting, make sure the User-Agent setting exactly matches your browser, and run Gopeed on the same network/proxy as your browser."
      : lastStatus === 404
        ? "Every candidate playlist returned 404; check the pasted URL."
        : "Network error reaching the CDN host(s). Check connectivity.";
    throwUserError(
      "No working m3u8 (last HTTP " + (lastStatus || "error") + " on " + lastUrl + "). " + hint
    );
  }
  gopeed.logger.info("[missav] Working m3u8: " + workingUrl);

  // 主清单（#EXT-X-STREAM-INF）→ 按「质量」设置挑选变体（默认最高码率）
  if (workingBody && workingBody.indexOf("#EXT-X-STREAM-INF") !== -1) {
    const quality = ((gopeed.settings && gopeed.settings.quality) || "best").toLowerCase();
    const variant = pickVariant(workingBody, workingUrl, quality);
    if (variant) {
      gopeed.logger.info("[missav] Master playlist -> quality \"" + quality + "\" (" + (variant.label || variant.height + "p?") + ", " + variant.bandwidth + " bps) -> " + variant.url);
      workingUrl = variant.url;
    }
  }

  ctx.res = buildRes(workingUrl, headers, nameFromUrl(workingUrl));
});

function buildRes(url, headers, name) {
  return {
    name: name,
    size: 0,
    range: false,
    files: [
      {
        name: name + ".mp4",
        path: "",
        req: {
          url: url,
          method: "GET",
          extra: {
            header: headers,
          },
        },
      },
    ],
  };
}

/** 从 URL 路径中提取 missav 视频 UUID。 */
function uuidsFromPath(url) {
  try {
    const segs = new URL(url).pathname.split("/").filter(Boolean);
    const uuid = segs.find(function (s) { return UUID_PATH_RE.test(s); });
    return uuid ? [uuid.toLowerCase()] : [];
  } catch (_) {
    return [];
  }
}

/** 从 URL 推导任务名：优先 UUID 前 8 位 + 画质段。 */
function nameFromUrl(url) {
  try {
    const segs = new URL(url).pathname.split("/").filter(Boolean);
    let base = "";
    const uuid = segs.find(function (s) { return UUID_PATH_RE.test(s); });
    const q = segs.find(function (s) { return /^\d{3,4}p$/i.test(s); });
    if (uuid) base = uuid.slice(0, 8);
    if (q) base += (base ? "-" : "") + q.toLowerCase();
    if (!base) {
      const last = segs[segs.length - 1] || "hls";
      base = last.replace(/\.m3u8([\?#].*)?$/i, "") || "hls";
    }
    return base.replace(/[\\/:*?"<>|]/g, "_");
  } catch (_) {
    return "hls";
  }
}

/**
 * 构建候选地址（优先级）：
 * 1. 原始地址；2. c.<host> / 去掉 c. 前缀；3. surrit.mrstcdn.store 镜像；
 * 4. 同族 CDN surrit/nineyu/fourhoi × com/store；5. UUID playlist.m3u8 主清单。
 */
function buildCandidates(m3u8Url, uuids) {
  const list = [];
  const push = function (u) {
    if (u && list.indexOf(u) === -1) list.push(u);
  };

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

  (uuids || []).slice(0, 2).forEach(function (uuid) {
    ["https://surrit.com/", "https://c.surrit.com/", "https://surrit.mrstcdn.store/"].forEach(
      function (base) {
        push(base + uuid + "/playlist.m3u8");
      }
    );
  });

  return list;
}

/** GET 并校验 m3u8 文本。返回 { ok, body } 或 { ok: false, status }。 */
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

/** 相对地址解析：优先 URL 基址，失败时手工拼接。 */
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