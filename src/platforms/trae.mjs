// Trae CN 每日签到积分（免费版实测 +100/天，随活动浮动）。
// 登录：服务端生成合成设备身份 → 用户在自己浏览器打开 OAuth 授权页登录 →
// 把回调 URL 粘贴回服务端 → 换 token，之后 refresh_token + 设备签名自动续期。
// 每账号一个合成设备：服务端按 device_id 做绑定上限与每日签到去重，共用设备
// 只有第一个账号能签到。同一账号不要服务端与桌面客户端同时保活
// （refresh_token 一次一换，互相踢下线）。
// 协议参考 MIT 项目 smart-open/TraeWorkAssistant 与 BorisSun0424-boop/zaoba。
import {
  createHash, generateKeyPairSync, randomBytes, randomInt, randomUUID, sign as cryptoSign,
} from 'node:crypto';

const CLIENT_ID = process.env.TRAE_CLIENT_ID || 'ono9krqynydwx5';
const APP_VERSION = process.env.TRAE_APP_VERSION || '3.3.100';
const PLUGIN_VERSION = process.env.TRAE_PLUGIN_VERSION || '2.3.83560';
const EXCHANGE_HOSTS = new Set(['api.trae.com.cn', 'api.trae.cn', 'api.trae.com']);

export function createTraeIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  let deviceId = String(randomInt(1, 10));
  while (deviceId.length < 15) deviceId += String(randomInt(0, 10));
  return {
    deviceId,
    machineId: randomBytes(16).toString('hex'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    marketUserId: randomUUID(),
    vscodeSessionId: randomBytes(16).toString('hex'),
  };
}

export function createPkce() {
  const verifier = randomBytes(32).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildTraeAuthUrl(identity, { loginTraceId, codeChallenge }) {
  const params = new URLSearchParams({
    login_version: '1',
    auth_from: 'trae',
    login_channel: 'native_ide',
    plugin_version: PLUGIN_VERSION,
    auth_type: 'local',
    client_id: CLIENT_ID,
    redirect: '0',
    login_trace_id: loginTraceId,
    auth_callback_url: 'http://127.0.0.1:17388/authorize',
    machine_id: identity.machineId,
    device_id: identity.deviceId,
    x_device_id: identity.deviceId,
    x_machine_id: identity.machineId,
    x_device_brand: 'NAS',
    x_device_type: 'windows',
    x_os_version: 'Windows',
    x_env: '',
    x_app_version: APP_VERSION,
    x_app_type: 'stable',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    channel_name: 'common',
  });
  return `https://www.trae.cn/authorization?${params.toString()}`;
}

// 解析用户粘贴回来的回调 URL。返回 {authCode, userId, name, host, loginTraceId}
// 或旧形态 {accessToken, refreshToken, userId, name}。
export function parseTraeCallback(rawUrl) {
  const url = new URL(String(rawUrl).trim());
  const q = url.searchParams;
  const out = { loginTraceId: q.get('loginTraceID') || q.get('login_trace_id') || '' };
  const host = q.get('host') || '';
  out.host = EXCHANGE_HOSTS.has(host) ? host : 'api.trae.com.cn';
  if (q.get('authCodeInfo')) {
    const info = JSON.parse(q.get('authCodeInfo'));
    out.authCode = info.AuthCode || info.authCode || '';
  }
  if (q.get('userInfo')) {
    const user = JSON.parse(q.get('userInfo'));
    out.userId = String(user.UserID || user.userId || user.user_id || '');
    out.name = user.ScreenName || user.name || '';
  }
  if (q.get('refreshToken')) out.refreshToken = q.get('refreshToken');
  if (q.get('accessToken')) out.accessToken = q.get('accessToken');
  if (q.get('userId')) out.userId = q.get('userId');
  if (q.get('userName')) out.name = q.get('userName');
  if (!out.authCode && !out.refreshToken) {
    throw new Error('回调 URL 里没有 authCodeInfo 或 refreshToken，请确认粘贴的是授权完成后地址栏的完整 URL');
  }
  return out;
}

function exchangeHeaders(identity) {
  return {
    'content-type': 'application/json',
    accept: '*/*',
    'x-device-id': identity.deviceId,
    'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    'x-platform-code': 'IDE_PC',
    // 必须为空字符串：不带报 20403，带旧 token 报 20405
    'x-cloudide-token': '',
  };
}

function digToken(payload) {
  const result = payload?.Result || payload?.result || payload?.data || payload || {};
  return {
    accessToken: result.Token || result.AccessToken || result.accessToken || result.access_token || '',
    refreshToken: result.RefreshToken || result.refreshToken || result.refresh_token || '',
    error: payload?.ResponseMetadata?.Error || null,
  };
}

export async function exchangeTraeAuthCode(identity, { authCode, codeVerifier, host }, fetchImpl = fetch) {
  const res = await fetchImpl(`https://${host}/trae/api/v2/oauth/ExchangeToken`, {
    method: 'POST',
    headers: exchangeHeaders(identity),
    body: JSON.stringify({
      ClientID: CLIENT_ID,
      AuthCode: authCode,
      CodeVerifier: codeVerifier,
      DeviceInfo: {
        DeviceID: identity.deviceId,
        MachineID: identity.machineId,
        PlatformCode: 'IDE_PC',
        DeviceType: 'PC',
        DeviceName: '',
        DeviceModel: '',
        ClientVersion: APP_VERSION,
        DevicePublicKey: identity.publicKeyPem,
        DeviceBrand: '',
        DeviceCPU: '',
        OSInfo: '',
        OSVersion: '',
      },
      IDEVersion: APP_VERSION,
    }),
    signal: AbortSignal.timeout(30000),
  });
  const payload = await res.json().catch(() => null);
  const { accessToken, refreshToken, error } = digToken(payload);
  if (!accessToken) {
    throw new Error(`换 token 失败：HTTP ${res.status} ${error ? `${error.Code} ${error.Message}` : ''}`.trim());
  }
  return { accessToken, refreshToken };
}

export function deviceProof(session, timestamp, nonce) {
  const text = ['POST', '/trae/api/v3/oauth/ExchangeToken', CLIENT_ID, session.refreshToken, timestamp, nonce].join('\n');
  const signature = cryptoSign('sha256', Buffer.from(text, 'utf8'), {
    key: session.privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return { Signature: signature.toString('base64'), Timestamp: timestamp, Nonce: nonce };
}

export async function refreshTraeToken(session, fetchImpl = fetch) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(16).toString('hex');
  const res = await fetchImpl('https://api.trae.com.cn/trae/api/v3/oauth/ExchangeToken', {
    method: 'POST',
    headers: exchangeHeaders(session),
    body: JSON.stringify({
      ClientID: CLIENT_ID,
      RefreshToken: session.refreshToken,
      DeviceID: session.deviceId,
      PlatformCode: 'IDE_PC',
      DeviceProof: deviceProof(session, timestamp, nonce),
    }),
    signal: AbortSignal.timeout(30000),
  });
  const payload = await res.json().catch(() => null);
  const { accessToken, refreshToken, error } = digToken(payload);
  if (!accessToken) {
    const code = String(error?.Code || '');
    const msg = String(error?.Message || '');
    if (code === '20101' || /refresh token is invalid/i.test(msg)) {
      const e = new Error('refresh_token 已失效，请重新运行 login trae 登录');
      e.code = 'needs_login';
      throw e;
    }
    throw new Error(`刷新 token 失败：HTTP ${res.status} ${code} ${msg}`.trim());
  }
  return {
    accessToken,
    // 一次一换；响应缺失时保留旧值
    refreshToken: refreshToken || session.refreshToken,
  };
}

export function jwtExpiresAt(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8'));
    return Number(payload.exp || 0) * 1000;
  } catch {
    return 0;
  }
}

function checkinHeaders(session) {
  return {
    accept: '*/*',
    'accept-language': 'zh-CN',
    authorization: `Cloud-IDE-JWT ${session.accessToken}`,
    'content-type': 'application/json',
    'user-agent': 'VSCode 1.107.1 (TRAE SOLO CN)',
    'x-market-client-id': 'VSCode 1.107.1',
    'x-market-user-id': session.marketUserId,
    'x-user-region': 'CN',
    'x-device-id': session.deviceId,
    'x-lgw-req-sdk-type': '3',
    'package-type': 'stable_cn',
    'x-request-id': randomBytes(16).toString('hex'),
    'x-lscbd-aid': '787976',
    'x-lscbd-platform': 'windows',
    'app-version': '0.1.45',
    'x-tt-trace-id': `00-${randomBytes(8).toString('hex')}-01`,
    'vscode-sessionid': session.vscodeSessionId,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'no-cors',
    'sec-fetch-site': 'none',
  };
}

async function checkinCall(session, action, body, fetchImpl) {
  const res = await fetchImpl(`https://api.trae.cn/trae/api/v2/ug/checkin_credits/${action}`, {
    method: 'POST',
    headers: checkinHeaders(session),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { http: res.status, json };
}

function readCheckedIn(json) {
  const v = json?.checked_in ?? json?.data?.checked_in;
  return v === true;
}

function readCredits(json) {
  const v = json?.credits ?? json?.data?.credits;
  return Number.isFinite(Number(v)) ? Number(v) : null;
}

function readReward(json) {
  const keys = ['reward', 'reward_credits', 'claim_credits', 'checkin_credits', 'delta', 'increase', 'obtain', 'gained', 'credits', 'amount'];
  for (const src of [json, json?.data]) {
    if (!src) continue;
    for (const k of keys) {
      if (Number.isFinite(Number(src[k])) && src[k] !== null && src[k] !== undefined && src[k] !== '') {
        return Number(src[k]);
      }
    }
  }
  return null;
}

// 返回 {status, credit, bizMessage, sessionPatch}；sessionPatch 为续期后的新 token。
export async function traeCheckin(session, { fetchImpl = fetch } = {}) {
  const started = Date.now();
  const done = (status, extra = {}) => ({ status, ms: Date.now() - started, upstreamCode: 0, ...extra });
  let patch = null;
  const ensureToken = async (force = false) => {
    const exp = jwtExpiresAt(session.accessToken);
    if (!force && exp && exp - Date.now() > 24 * 3600 * 1000) return;
    const next = await refreshTraeToken(session, fetchImpl);
    session.accessToken = next.accessToken;
    session.refreshToken = next.refreshToken;
    patch = { accessToken: next.accessToken, refreshToken: next.refreshToken };
  };
  try {
    await ensureToken();
  } catch (e) {
    if (e.code === 'needs_login') return done('needs_login', { bizMessage: e.message });
    return done('unknown', { bizMessage: e.message });
  }

  const bodyStyle = session.claimBodyStyle || 'req_source';
  const body = bodyStyle === 'empty' ? {} : { req_source: 1 };
  let statusRes;
  try {
    statusRes = await checkinCall(session, 'status', body, fetchImpl);
    if (statusRes.http === 401) {
      await ensureToken(true);
      statusRes = await checkinCall(session, 'status', body, fetchImpl);
    }
  } catch (e) {
    if (e.code === 'needs_login') return done('needs_login', { bizMessage: e.message, sessionPatch: patch });
    return done('unknown', { bizMessage: `网络错误：${e.message}`, sessionPatch: patch });
  }
  if (statusRes.http === 401) {
    return done('needs_login', { upstreamCode: 401, bizMessage: '会话失效，请重新运行 login trae 登录', sessionPatch: patch });
  }
  if (statusRes.http === 429) return done('rate_limited', { upstreamCode: 429, sessionPatch: patch });
  const before = readCredits(statusRes.json);
  if (readCheckedIn(statusRes.json)) {
    return done('done', { credit: before ?? undefined, sessionPatch: patch });
  }

  let claim = await checkinCall(session, 'claim', body, fetchImpl).catch((e) => ({ http: 0, json: null, error: e }));
  // 请求体两处记载不一致（{} 与 {"req_source":1}），首选失败时换另一种重试一次并记住
  if (claim.http === 200 && Number(claim.json?.code) !== 0 && !session.claimBodyStyle) {
    const alt = bodyStyle === 'empty' ? { req_source: 1 } : {};
    const retry = await checkinCall(session, 'claim', alt, fetchImpl).catch(() => null);
    if (retry && retry.http === 200 && Number(retry.json?.code) === 0) {
      claim = retry;
      patch = { ...(patch || {}), claimBodyStyle: bodyStyle === 'empty' ? 'req_source' : 'empty' };
    }
  }
  const msg = String(claim.json?.message || claim.json?.msg || '');
  if (/已经签到|已签到|already checked/i.test(msg)) {
    return done('done', { sessionPatch: patch });
  }
  if (/绑定的账户数量已达上限/.test(msg)) {
    return done('unknown', { bizMessage: '该设备绑定账号数已达上限，请删除账号后重新登录生成新设备', sessionPatch: patch });
  }
  if (claim.http === 401) {
    return done('needs_login', { upstreamCode: 401, bizMessage: '会话失效，请重新运行 login trae 登录', sessionPatch: patch });
  }
  if (claim.http === 429) return done('rate_limited', { upstreamCode: 429, sessionPatch: patch });
  if (claim.http === 200 && Number(claim.json?.code) === 0) {
    let credit = readReward(claim.json);
    if (credit === null || credit === before) {
      const after = await checkinCall(session, 'status', body, fetchImpl).catch(() => null);
      const afterCredits = after ? readCredits(after.json) : null;
      if (afterCredits !== null && before !== null) credit = afterCredits - before;
      else if (afterCredits !== null) credit = afterCredits;
    }
    return done('claimed', { credit: credit ?? undefined, sessionPatch: patch });
  }
  return done('unknown', {
    upstreamCode: Number(claim.json?.code || claim.http || 0),
    bizMessage: msg || `签到接口返回 HTTP ${claim.http}`,
    sessionPatch: patch,
  });
}
