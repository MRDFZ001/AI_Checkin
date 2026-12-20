// Qoder CN 每日 Credits 领取（100 Credits/天，每天 10:00 UTC+8 刷新，30 天有效）。
// 登录：桌面端登录态为 DPAPI/钥匙串加密，服务端无法读取，只能手动粘贴
// access token 导入；token 过期后重新登录桌面端、重新粘贴。
// 资格：试用期/个人付费订阅/会员卡用户，免费体验版不可领。
// 接口与判定参考 MIT 项目 88lin/workbuddy-auto-signin 的 qoder_signin.py。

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
  const done = (status, extra = {}) => ({ status, ms: Date.now() - started, upstreamCode: 0, ...extra });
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
    return done('needs_login', { upstreamCode: 401, bizMessage: 'token 已失效，请重新登录 Qoder 桌面端后重新粘贴 token' });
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
      return done('needs_login', { upstreamCode: 401, bizMessage: 'token 已失效，请重新粘贴' });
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
