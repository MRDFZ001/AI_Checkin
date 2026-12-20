import { randomBytes } from 'node:crypto';

// 纯 HTTP 二维码登录：移植自 doubao2api 的 doubao2api/qr_login.py（QRLogin）。
// 对照 doubao2api 源码核实过：取码是 GET /passport/web/get_qrcode/（不是
// README 里的 POST /passport/web/scan_qrcode/），登录 aid=497858（别和签到 aid=1044603 混用）。
// 本模块只负责“拿会话”，不碰 vault、不写盘（PNG 落盘由 run.mjs 的 login 命令做）。
export const LOGIN_ORIGIN = 'https://www.doubao.com';
export const LOGIN_AID = 497858;
export const POLL_INTERVAL_MS = 1500;
export const QR_TIMEOUT_MS = 120000;

const CHROME_VERSION = '148.0.0.0';
// 2026-12-12 三次扫码失败后补齐浏览器一致性头：此前只有 UA/Accept/Referer/Origin，
// 真实 Chrome 的 passport XHR 还带 Accept-Language 与 sec-ch-ua / sec-fetch-*，
// 缺这些是风控眼里“不像浏览器”的信号之一（TLS 指纹仍是 Node 的，改不了）。
export const BASE_HEADERS = {
  'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36`,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  Referer: 'https://www.doubao.com/chat/login',
  Origin: 'https://www.doubao.com',
  'sec-ch-ua': `"Chromium";v="148", "Google Chrome";v="148", "Not-A.Brand";v="99"`,
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
};
// 落地页（文档请求）用的头：真实浏览器先打开页面、执行 JS 种 Cookie，再发 passport XHR。
export const DOCUMENT_HEADERS = {
  'User-Agent': BASE_HEADERS['User-Agent'],
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'sec-ch-ua': BASE_HEADERS['sec-ch-ua'],
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
};

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function randStr(n) {
  return [...randomBytes(n)].map((b) => ALNUM[b % ALNUM.length]).join('');
}

// generate_device_params()：每次登录生成一套新设备参数。
// fp = "verify_" + 8-4-4-4-12 段随机串；device_id 取 7×10^15 量级；web_id 取 7.6×10^18 量级。
// web_id 超出 JS 安全整数，用 BigInt 生成。
function randBigInt(min, max) {
  const range = max - min;
  const bytes = Math.ceil(range.toString(2).length / 8);
  let v;
  do {
    v = BigInt(`0x${randomBytes(bytes).toString('hex')}`);
  } while (v > range);
  return min + v;
}
export function generateDeviceParams() {
  const fp = `verify_${randStr(8)}_${randStr(4)}_${randStr(4)}_${randStr(4)}_${randStr(12)}`;
  const deviceId = String(randBigInt(7000000000000000n, 7999999999999999n));
  const webId = String(randBigInt(7600000000000000000n, 7699999999999999999n));
  return { fp, device_id: deviceId, web_id: webId };
}

export function serializeCookies(cookies) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

// 解析一跳响应的 Set-Cookie，返回 {名: 值}（只取第一段，忽略属性）
export function parseSetCookies(res) {
  const out = {};
  const headers = typeof res.headers?.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [];
  for (const h of headers) {
    const first = h.split(';')[0].trim();
    const eq = first.indexOf('=');
    if (eq > 0) out[first.slice(0, eq)] = first.slice(eq + 1);
  }
  return out;
}

// _http_get：同步 GET，手动跟随跳转（最多 10 跳），逐跳收齐 Set-Cookie。
// 返回 { status, body, cookies }，cookies 为本调用新增的全部 Cookie。
export async function httpGet(url, headers, cookies, fetchImpl, { followRedirects = false, timeoutMs = 10000 } = {}) {
  const fetchFn = fetchImpl || fetch;
  const newCookies = {};
  let current = url;
  const hops = followRedirects ? 10 : 1;
  let status = 0;
  let body = '';
  for (let i = 0; i < hops; i++) {
    const merged = { ...cookies, ...newCookies };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchFn(current, {
        headers: {
          ...headers,
          ...(Object.keys(merged).length ? { Cookie: serializeCookies(merged) } : {}),
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    Object.assign(newCookies, parseSetCookies(res));
    status = res.status;
    body = await res.text();
    const loc = res.headers.get('location');
    if (followRedirects && res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).href;
      continue;
    }
    return {
      status, body, cookies: newCookies,
      location: loc || '',
      contentType: res.headers.get('content-type') || '',
    };
  }
  return { status, body, cookies: newCookies, location: '', contentType: '' };
}

// 会话日志（脱敏）：只记阶段、HTTP 状态和 Cookie 名，绝不记值。
// 2026-12-12 第三次扫码在确认建会话时被 2156 拒绝，此前日志看不到会话罐里
// 到底有哪些 Cookie（有没有 ttwid / passport_csrf_token / s_v_web_id），下次靠它定性。
function logSession(stage, httpStatus, sessionCookies, extra = {}) {
  console.log(`[qr-session] ${JSON.stringify({
    stage, http: httpStatus, cookieNames: Object.keys(sessionCookies).sort(), ...extra,
  })}`);
}

// 强制刷新 CSRF：调 csrf_token 接口拿新 token 并更新 Cookie 罐。
// 轮询撞 2156 时用一次，排除 CSRF 在确认阶段被轮换/失效的可能。
export async function refreshCsrfToken(sessionCookies, fetchImpl) {
  const url = `${LOGIN_ORIGIN}/passport/safe/csrf_token/?aid=${LOGIN_AID}&account_sdk_source=web&sdk_version=2.2.5`;
  const r = await httpGet(url, BASE_HEADERS, sessionCookies, fetchImpl);
  Object.assign(sessionCookies, r.cookies);
  let token = '';
  try {
    const data = JSON.parse(r.body);
    if (data.error_code === 0) token = data?.data?.passport_csrf_token || '';
  } catch { /* fall through */ }
  token = token || sessionCookies.passport_csrf_token || sessionCookies.passport_csrf_token_default || '';
  if (token) sessionCookies.passport_csrf_token = token;
  logSession('csrf-refresh', r.status, sessionCookies, { csrfLen: token.length });
  return token;
}

// _get_csrf_token() 增强版：真实浏览器先落地 /（302 到 /chat）再进 /chat/login，
// 沿途每一跳都可能种 Cookie（ttwid 等）。旧实现只 GET / 且不跟跳转，只拿到
// 第一跳的 Cookie，罐子比真实浏览器薄得多。现跟随跳转走完两步，并补齐
// JS 本会种的设备 Cookie（s_v_web_id/device_id/web_id，格式同 generateDeviceParams），
// 让确认建会话时服务端看到的是一个完整的浏览器会话。
export async function getCsrfToken(sessionCookies, fetchImpl) {
  const home = await httpGet(`${LOGIN_ORIGIN}/`, DOCUMENT_HEADERS, sessionCookies, fetchImpl, { followRedirects: true });
  Object.assign(sessionCookies, home.cookies);
  logSession('landing-home', home.status, sessionCookies);
  try {
    const login = await httpGet(`${LOGIN_ORIGIN}/chat/login`, DOCUMENT_HEADERS, sessionCookies, fetchImpl, { followRedirects: true });
    Object.assign(sessionCookies, login.cookies);
    logSession('landing-login', login.status, sessionCookies);
  } catch { /* 登录页落地失败不致命，继续走 CSRF 接口 */ }
  if (!sessionCookies.s_v_web_id || !sessionCookies.device_id || !sessionCookies.web_id) {
    const p = generateDeviceParams();
    sessionCookies.s_v_web_id = sessionCookies.s_v_web_id || p.fp;
    sessionCookies.device_id = sessionCookies.device_id || p.device_id;
    sessionCookies.web_id = sessionCookies.web_id || p.web_id;
    logSession('seed-device-cookies', 0, sessionCookies);
  }
  for (const name of ['passport_csrf_token', 'passport_csrf_token_default']) {
    if (sessionCookies[name]) {
      logSession('csrf-from-cookie', 0, sessionCookies, { csrfLen: sessionCookies[name].length });
      return sessionCookies[name];
    }
  }
  return refreshCsrfToken(sessionCookies, fetchImpl);
}

// _get_qr_code()：返回 { token, qrBytes }。
// data.qrcode 是原始 base64 字符串（PNG），不是 data URI；兼容三种形态：
// data: 开头去前缀再解码、http 开头下载、其它当裸 base64 解码。
export function decodeQrBytes(qrcodeRaw) {
  if (!qrcodeRaw) return Buffer.alloc(0);
  if (qrcodeRaw.startsWith('data:')) {
    return Buffer.from(qrcodeRaw.split(',').slice(1).join(','), 'base64');
  }
  if (qrcodeRaw.startsWith('http')) return null; // 调用方下载
  return Buffer.from(qrcodeRaw, 'base64');
}

export async function getQrCode(csrfToken, sessionCookies, fetchImpl) {
  const nextUrl = encodeURIComponent('https://www.doubao.com');
  const url = `${LOGIN_ORIGIN}/passport/web/get_qrcode/?next=${nextUrl}&aid=${LOGIN_AID}&account_sdk_source=web&sdk_version=2.2.5`;
  const headers = { ...BASE_HEADERS, 'x-tt-passport-csrf-token': csrfToken };
  const r = await httpGet(url, headers, sessionCookies, fetchImpl);
  Object.assign(sessionCookies, r.cookies);
  const data = JSON.parse(r.body);
  const qrData = data.data || {};
  const errorCode = qrData.error_code ?? data.error_code ?? -1;
  if (errorCode !== 0 || data.message !== 'success') {
    throw new Error(`获取二维码失败：error_code=${errorCode}`);
  }
  const token = qrData.token || '';
  if (!token) throw new Error('二维码响应中无 token');
  const qrcodeRaw = qrData.qrcode || qrData.qrcode_url || '';
  let qrBytes = decodeQrBytes(qrcodeRaw);
  if (qrBytes === null) {
    // http 链接：下载图片
    const fetchFn = fetchImpl || fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetchFn(qrcodeRaw, { signal: controller.signal });
      qrBytes = Buffer.from(await res.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }
  }
  return { token, qrBytes };
}

// 调试日志（脱敏）：2026-12-12 连续两次扫码到 scanned 后始终等不到 confirmed、
// 120 秒过期，手机端均已点确认。对照 doubao2api qr_login.py 后确认轮询请求、
// aid、CSRF、状态映射均无移植差异，故怀疑确认后接口返回的不是预期的
// status=confirmed JSON（状态值变化 / 带 redirect_url 但 error_code 或 message
// 不对 / 直接 302 跳转），而旧代码把这些情况静默吞掉继续轮询。
// 因此每次轮询都打一行脱敏摘要：只记 HTTP 状态、error_code、message、
// data 的键名与短标量字段（status/description 等）、是否有 redirect_url
// 及其 host+path、响应新设的 Cookie 名。绝不记 token、Cookie 值、
// redirect_url 的 query、二维码内容。
const DEBUG_DENY_KEYS = new Set(['token', 'qrcode', 'qrcode_url', 'redirect_url', 'csrf_token', 'passport_csrf_token']);
export function sanitizePollDebug({ httpStatus, contentType, location, body, newCookieNames, jarCookieNames, elapsedMs }) {
  const out = {
    t: `${Math.round(elapsedMs / 100) / 10}s`,
    http: httpStatus,
    ct: String(contentType || '').split(';')[0],
    bodyLen: typeof body === 'string' ? body.length : 0,
    setCookies: newCookieNames || [],
    jarCookies: jarCookieNames || [],
  };
  if (location) {
    try {
      const u = new URL(location, LOGIN_ORIGIN);
      out.location = `${u.host}${u.pathname}`;
    } catch { out.location = '(unparseable)'; }
  }
  try {
    const data = JSON.parse(body);
    out.topKeys = Object.keys(data || {}).sort();
    if (data && typeof data === 'object') {
      if ('error_code' in data) out.error_code = data.error_code;
      if ('message' in data) out.message = String(data.message).slice(0, 60);
      const d = data.data;
      if (d && typeof d === 'object') {
        out.dataKeys = Object.keys(d).sort();
        out.data = {};
        for (const [k, v] of Object.entries(d)) {
          if (DEBUG_DENY_KEYS.has(k)) {
            if (k === 'redirect_url' && v) {
              try {
                const u = new URL(String(v), LOGIN_ORIGIN);
                out.data.redirect_url = `${u.host}${u.pathname}`;
              } catch { out.data.redirect_url = '(present)'; }
            } else if (v) {
              out.data[k] = '(present)';
            }
            continue;
          }
          if (typeof v === 'string') out.data[k] = v.length > 80 ? `${v.slice(0, 80)}…(len=${v.length})` : v;
          else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out.data[k] = v;
          else out.data[k] = Array.isArray(v) ? `(array len=${v.length})` : '(object)';
        }
      } else if ('data' in data) {
        out.dataType = typeof d;
      }
    }
  } catch {
    out.json = false;
  }
  return out;
}

// _poll_qr_connect()：每 1.5 秒轮询，120 秒超时。
// onStatus(status, message) 回调只报状态流转（waiting_scan / scanned / confirmed / expired）。
// 返回 { status: 'confirmed'|'expired'|'error', cookies, sessionid, error }。
export async function pollQrConnect(token, csrfToken, sessionCookies, fetchImpl, onStatus) {
  const start = Date.now();
  let lastStatus = '';
  let csrf = csrfToken;
  let busy2156 = 0; // 2156 连续次数：确认建会话被通用错误拒绝的信号
  const report = (status, message) => {
    if (status !== lastStatus) {
      lastStatus = status;
      if (onStatus) onStatus(status, message);
    }
  };
  const confirmWithRedirect = async (redirectUrl) => {
    report('confirmed', '登录成功');
    let cookies = { ...sessionCookies };
    if (redirectUrl) {
      cookies = await extractSessionFromRedirect(redirectUrl, sessionCookies, fetchImpl);
    }
    return { status: 'confirmed', cookies, sessionid: cookies.sessionid || '', error: '' };
  };
  while (true) {
    if (Date.now() - start >= QR_TIMEOUT_MS) {
      return { status: 'expired', cookies: sessionCookies, sessionid: '', error: '二维码已过期（超时）' };
    }
    const nextUrl = encodeURIComponent('https://www.doubao.com');
    const url = `${LOGIN_ORIGIN}/passport/web/check_qrconnect/?next=${nextUrl}&token=${encodeURIComponent(token)}&aid=${LOGIN_AID}&account_sdk_source=web&sdk_version=2.2.5`;
    const headers = { ...BASE_HEADERS, 'x-tt-passport-csrf-token': csrf };
    let r;
    try {
      r = await httpGet(url, headers, sessionCookies, fetchImpl);
      Object.assign(sessionCookies, r.cookies);
    } catch (e) {
      console.log(`[qr-poll] ${JSON.stringify({ t: `${Math.round((Date.now() - start) / 100) / 10}s`, fetchError: String(e?.name || e).slice(0, 60) })}`);
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    console.log(`[qr-poll] ${JSON.stringify(sanitizePollDebug({
      httpStatus: r.status,
      contentType: r.contentType,
      location: r.location,
      body: r.body,
      newCookieNames: Object.keys(r.cookies || {}),
      jarCookieNames: Object.keys(sessionCookies).sort(),
      elapsedMs: Date.now() - start,
    }))}`);
    // 确认后若接口直接 302 跳转（而非 JSON）：跟随跳转收 Cookie，
    // 拿到 sessionid 才算确认成功，否则继续轮询（日志已记录 location）。
    if (r.status >= 300 && r.status < 400 && r.location) {
      const cookies = await extractSessionFromRedirect(
        new URL(r.location, LOGIN_ORIGIN).href, sessionCookies, fetchImpl,
      );
      if (cookies.sessionid) {
        report('confirmed', '登录成功');
        return { status: 'confirmed', cookies, sessionid: cookies.sessionid, error: '' };
      }
      await new Promise((res) => setTimeout(res, POLL_INTERVAL_MS));
      continue;
    }
    try {
      const data = JSON.parse(r.body);
      const qrData = data.data || {};
      const errorCode = qrData.error_code ?? data.error_code ?? -1;
      const redirectUrl = qrData.redirect_url || '';
      if (errorCode !== 0 || data.message !== 'success') {
        // 带 redirect_url 的非 success 响应：旧代码直接丢弃继续轮询，
        // 若确认成功走的是这条路，就会永远等不到 confirmed。
        if (redirectUrl) return confirmWithRedirect(redirectUrl);
        const desc = String(qrData.description || '').toLowerCase();
        if (desc.includes('expired') || desc.includes('过期')) {
          return { status: 'expired', cookies: sessionCookies, sessionid: '', error: '二维码已过期' };
        }
        if (errorCode === 2156) {
          // 2026-12-12 第三次扫码：new 正常，确认后直接切 2156
          // “服务繁忙，请刷新页面或清除缓存后重试”，且永不恢复。
          // 先刷新一次 CSRF 排除会话失效；连续 3 次仍 2156 就止损退出，
          // 不再干等 120 秒反复轮询（越轮询越像机器人、越加重风控）。
          busy2156++;
          if (busy2156 === 1) {
            try { csrf = (await refreshCsrfToken(sessionCookies, fetchImpl)) || csrf; } catch { /* 刷新失败也继续计数 */ }
          }
          if (busy2156 >= 3) {
            return {
              status: 'error', cookies: sessionCookies, sessionid: '',
              error: '确认后服务端返回 2156（服务繁忙），会话建立被拒绝，已止损停止轮询',
            };
          }
          await new Promise((res) => setTimeout(res, 2000));
          continue;
        }
        await new Promise((res) => setTimeout(res, 2000));
        continue;
      }
      busy2156 = 0;
      const qrStatus = String(qrData.status || '').toLowerCase();
      if (qrStatus === 'new') {
        report('waiting_scan', '等待扫码');
      } else if (qrStatus === 'scanned') {
        report('scanned', '已扫码，请在手机上确认');
      } else if (['confirmed', 'success', 'authorized', 'done'].includes(qrStatus) || redirectUrl) {
        return confirmWithRedirect(redirectUrl);
      } else if (qrStatus === 'expired') {
        return { status: 'expired', cookies: sessionCookies, sessionid: '', error: '二维码已过期' };
      }
      // 未知状态值：不吞，调试日志里已原样记录，下次扫码即可定性。
    } catch {
      // JSON 解析失败：调试日志已记录 http/ct/bodyLen，本轮继续
    }
    await new Promise((res) => setTimeout(res, POLL_INTERVAL_MS));
  }
}

// _extract_session_from_redirect()：跟随跳转链收齐全部 Set-Cookie（手动跟随，最多 10 跳）。
export async function extractSessionFromRedirect(redirectUrl, sessionCookies, fetchImpl) {
  const r = await httpGet(redirectUrl, BASE_HEADERS, sessionCookies, fetchImpl, {
    followRedirects: true, timeoutMs: 15000,
  });
  return { ...sessionCookies, ...r.cookies };
}
