// WorkBuddy / CodeBuddy 每日签到（100 积分/天）。
// 登录：无服务端登录流程，导入桌面端或 CodeBuddy CLI 写出的明文凭据 JSON
// （~/.workbuddy/auth/workbuddy-desktop.info 等），之后纯 HTTP 调用。
// 新版桌面端凭据可能是 $wbEncrypted 加密信封，服务端无法解密，导入时拒绝，
// 请改用 CodeBuddy CLI 明文凭据或旧版桌面端凭据。
// 接口与判定参考 MIT 项目 88lin/workbuddy-auto-signin。

export function parseWorkbuddyCredential(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const auth = data?.auth || {};
  const account = data?.account || {};
  if (auth.accessToken && typeof auth.accessToken === 'object') {
    throw new Error('凭据是 $wbEncrypted 加密信封，服务端无法解密。请改用 CodeBuddy CLI 的明文凭据（Tencent-Cloud.coding-copilot.info）或旧版桌面端凭据重新导入。');
  }
  if (!auth.accessToken || typeof auth.accessToken !== 'string') {
    throw new Error('凭据缺少 auth.accessToken');
  }
  if (!account.uid) throw new Error('凭据缺少 account.uid');
  return {
    accessToken: auth.accessToken,
    uid: String(account.uid),
    enterpriseId: account.enterpriseId ? String(account.enterpriseId) : '',
    domain: auth.domain || '',
    endpoint: auth.endpoint || '',
    expiresAt: Number(auth.expiresAt || 0),
  };
}

export function workbuddyEndpoint(session) {
  if (session.endpoint) return session.endpoint.replace(/\/$/, '');
  if (session.domain === 'www.workbuddy.ai') return 'https://www.workbuddy.ai';
  if (session.domain === 'www.codebuddy.ai') return 'https://www.codebuddy.ai';
  return 'https://copilot.tencent.com';
}

function headers(session) {
  const h = {
    Accept: 'application/json',
    Authorization: `Bearer ${session.accessToken}`,
    'Content-Type': 'application/json',
    'X-User-Id': session.uid,
    'User-Agent': 'WorkBuddy',
  };
  if (session.enterpriseId) {
    h['X-Enterprise-Id'] = session.enterpriseId;
    h['X-Tenant-Id'] = session.enterpriseId;
  }
  if (session.domain) h['X-Domain'] = session.domain;
  return h;
}

// 响应嵌套层级不固定，按字段名深搜（与参考实现一致）。
export function dig(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (key in obj) return obj[key];
  for (const v of Object.values(obj)) {
    const hit = dig(v, key);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

async function post(session, path, fetchImpl) {
  const res = await fetchImpl(`${workbuddyEndpoint(session)}${path}`, {
    method: 'POST',
    headers: headers(session),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { http: res.status, json, text };
}

export async function workbuddyCheckin(session, { fetchImpl = fetch } = {}) {
  const started = Date.now();
  const done = (status, extra = {}) => ({ status, ms: Date.now() - started, upstreamCode: 0, ...extra });
  let statusRes;
  try {
    statusRes = await post(session, '/v2/billing/meter/checkin-activity-status', fetchImpl);
  } catch (e) {
    return done('unknown', { bizMessage: `网络错误：${e.message}` });
  }
  if (statusRes.http === 401) {
    return done('needs_login', { upstreamCode: 401, bizMessage: '凭据被拒绝，请在电脑重新登录 WorkBuddy 后重新导入凭据' });
  }
  if (statusRes.http === 403) {
    return done('unknown', { upstreamCode: 403, bizMessage: '接口返回 403（权限/业务拒绝）' });
  }
  const active = dig(statusRes.json, 'active');
  if (active === false) return done('inactive', { bizMessage: '签到活动未开启（非签到季）' });
  const checked = dig(statusRes.json, 'today_checked_in');
  if (checked === true || checked === 1) {
    return done('done', { credit: dig(statusRes.json, 'today_credit') ?? dig(statusRes.json, 'daily_credit') });
  }

  let claim;
  try {
    claim = await post(session, '/v2/billing/meter/daily-checkin', fetchImpl);
  } catch (e) {
    return done('unknown', { bizMessage: `网络错误：${e.message}` });
  }
  if (claim.http === 401) {
    return done('needs_login', { upstreamCode: 401, bizMessage: '凭据被拒绝，请重新导入凭据' });
  }
  const msg = String(dig(claim.json, 'msg') || dig(claim.json, 'message') || '');
  if (/(今日|今天).{0,2}(已|已经)(签到|打卡)/.test(msg)) return done('done');
  if (claim.http === 429 || /请求处理中/.test(msg)) {
    return done('pending', { bizMessage: '服务端处理中，稍后自动回查' });
  }
  const credit = dig(claim.json, 'credit');
  if (claim.http >= 200 && claim.http < 300 && credit !== undefined) {
    return done('claimed', { credit: Number(credit) });
  }
  if (claim.http >= 200 && claim.http < 300 && (claim.json === null || claim.text.trim() === 'null')) {
    return done('done');
  }
  return done('unknown', {
    upstreamCode: Number(dig(claim.json, 'code') || claim.http || 0),
    bizMessage: msg || `签到接口返回 HTTP ${claim.http}`,
  });
}
