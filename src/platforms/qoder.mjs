// Qoder CN 每日 Credits 领取（100 Credits/天，每天 10:00 UTC+8 刷新，30 天有效）。
// 登录：官方设备授权流——生成授权链接转二维码，手机扫码登录确认，服务端轮询
// 拿到 access token + refresh token，之后自动续期（协议参考 Apache-2.0 项目
// QwenLM/qwen-code 的 qoder oauth-client）。手动粘贴桌面端 token 保留为备选。
// 资格：试用期/个人付费订阅/会员卡用户，免费体验版不可领。
// 领取接口与判定参考 MIT 项目 88lin/workbuddy-auto-signin 的 qoder_signin.py。
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const QODER_CLIENT_ID = process.env.QODER_CLIENT_ID || 'ecaf4a7a-5e5b-4659-9a95-7a1570012a41';
const QODER_WEBSITE = 'https://qoder.cn';
const QODER_OPENAPI = 'https://gateway.qoder.com.cn';

// 生成设备授权：返回授权 URL（转二维码给用户扫）与轮询所需 nonce/verifier。
export function createQoderAuthorization() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const nonce = randomUUID();
  const params = new URLSearchParams({
    sourceType: 'QwenCode',
    challenge,
    challenge_method: 'S256',
    nonce,
    client_id: QODER_CLIENT_ID,
  });
  return { authUrl: `${QODER_WEBSITE}/device/selectAccounts?${params.toString()}`, nonce, verifier };
}

function parseExpiry(body) {
  if (body.expires_at) {
    const n = Number(body.expires_at);
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
    const parsed = Date.parse(body.expires_at);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (body.expires_in) return Date.now() + Number(body.expires_in) * 1000;
  return Date.now() + 30 * 24 * 3600 * 1000;
}

// 轮询设备授权结果：未授权返回 null，授权后返回会话。
export async function pollQoderToken({ nonce, verifier }, fetchImpl = fetch) {
  const query = new URLSearchParams({ nonce, verifier, challenge_method: 'S256' });
  const res = await fetchImpl(`${QODER_OPENAPI}/api/v1/deviceToken/poll?${query.toString()}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Qoder 授权轮询失败：HTTP ${res.status}`);
  const body = await res.json().catch(() => null);
  if (!body?.token) return null;
  return {
    token: body.token,
    refreshToken: body.refresh_token || '',
    userId: body.user_id || '',
    name: body.user_name || '',
    expiresAt: parseExpiry(body),
  };
}

// refresh token 续期（轮换，必须落盘）。
export async function refreshQoderToken(session, fetchImpl = fetch) {
  const res = await fetchImpl(`${QODER_OPENAPI}/api/v1/deviceToken/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ refresh_token: session.refreshToken }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const e = new Error(`Qoder token 续期被拒：HTTP ${res.status}，请重新运行 login qoder 扫码`);
    e.code = 'needs_login';
    throw e;
  }
  const body = await res.json().catch(() => null);
  const token = body?.device_token || body?.token;
  if (!token) throw new Error('Qoder token 续期未返回新 token');
  return {
    token,
    refreshToken: body.refresh_token || session.refreshToken,
    expiresAt: parseExpiry(body),
  };
}

export function qoderBase(session) {
  return session?.international ? 'https://openapi.qoder.sh' : 'https://openapi.qoder.com.cn';
}

function headers(session) {
  const h = {
    Accept: 'application/json',
    'User-Agent': 'Qoder/claim',
    // 缺这个头服务端返回空活动列表，必须带
    'Cosy-ClientType': '10',
    Authorization: `Bearer ${session.token}`,
  };
  if (session.machineId) h['Cosy-MachineId'] = session.machineId;
  if (session.machineToken) h['Cosy-MachineToken'] = session.machineToken;
  if (session.machineCode) h['Cosy-MachineCode'] = session.machineCode;
  return h;
}

// 从活动列表挑出窗口内可领/已领的权益活动。
export function selectQoderCampaigns(payload, nowSec = Math.floor(Date.now() / 1000)) {
  const list = payload?.campaigns || payload?.data?.campaigns || [];
  return (Array.isArray(list) ? list : []).filter((c) => {
    if (c.actionType !== 'CLAIM_BENEFIT') return false;
    if (c.startAt && nowSec < c.startAt) return false;
    if (c.endAt && nowSec > c.endAt) return false;
    return true;
  });
}

export async function qoderCheckin(session, { fetchImpl = fetch } = {}) {
  const started = Date.now();
  let sessionPatch = null;
  const done = (status, extra = {}) => ({
    status, ms: Date.now() - started, upstreamCode: 0,
    ...(sessionPatch ? { sessionPatch } : {}), ...extra,
  });
  // 设备授权会话：到期前 72 小时自动续期
  if (session.refreshToken && session.expiresAt
    && session.expiresAt - Date.now() < 72 * 3600 * 1000) {
    try {
      const next = await refreshQoderToken(session, fetchImpl);
      Object.assign(session, next);
      sessionPatch = next;
    } catch (e) {
      if (e.code === 'needs_login') return done('needs_login', { bizMessage: e.message });
      // 续期网络失败不阻断本次领取，旧 token 可能仍有效
    }
  }
  const base = qoderBase(session);
  let listRes;
  try {
    listRes = await fetchImpl(`${base}/sash/api/v1/me/campaigns`, {
      headers: headers(session),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    return done('unknown', { bizMessage: `网络错误：${e.message}` });
  }
  if (listRes.status === 401) {
    return done('needs_login', { upstreamCode: 401, bizMessage: 'token 已失效，请重新运行 login qoder 扫码登录' });
  }
  if (listRes.status === 403) {
    return done('ineligible', { upstreamCode: 403, bizMessage: '账号无领取资格（免费版/团队版不可领）' });
  }
  const payload = await listRes.json().catch(() => null);
  const campaigns = selectQoderCampaigns(payload);
  if (!campaigns.length) {
    return done('inactive', {
      bizMessage: '活动列表为空：可能无领取资格，或缺设备标识头导致活动未下发（导入时可一并粘贴 auth.machine-id）',
    });
  }
  const claimable = campaigns.filter((c) => c.claimStatus === 'CLAIMABLE');
  if (!claimable.length) {
    const claimed = campaigns.some((c) => c.claimStatus === 'CLAIMED');
    return done(claimed ? 'done' : 'inactive', {
      credit: campaigns.reduce((s, c) => s + Number(c.benefit?.amount || 0), 0) || undefined,
    });
  }
  let total = 0;
  for (const c of claimable) {
    let res;
    try {
      res = await fetchImpl(`${base}/sash/api/v1/me/campaigns/${c.campaignId || c.id}/claim`, {
        method: 'POST',
        headers: headers(session),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      return done('unknown', { bizMessage: `网络错误：${e.message}` });
    }
    if (res.status === 401) {
      return done('needs_login', { upstreamCode: 401, bizMessage: 'token 已失效，请重新运行 login qoder 扫码登录' });
    }
    const body = await res.json().catch(() => null);
    const st = body?.data?.status || body?.status;
    if (res.status === 200 && (st === 'CLAIMED' || body?.data?.replayed)) {
      total += Number(c.benefit?.amount || 0);
    } else {
      return done('unknown', {
        upstreamCode: res.status,
        bizMessage: `领取返回 HTTP ${res.status} status=${st || '-'}`,
      });
    }
  }
  return done('claimed', { credit: total || undefined });
}
