import { randomBytes } from 'node:crypto';

// 签到链路：移植自 doubao-work-gateway native/doubao-client.mjs 的 checkin()
// + dailyTasks()，只留签到相关，删 chat/catalog/quota/models。
// 端点、query、请求头、错误映射均对照 doubao-work-gateway 源码核实过，不重新发明接口。
export const ORIGIN = 'https://www.doubao.com';
export const SIGNIN_AID = 1044603;

const COMMON_QUERY = {
  aid: String(SIGNIN_AID),
  real_aid: String(SIGNIN_AID),
  device_platform: 'web',
  version_code: '20800',
  samantha_web: '1',
  web_platform: 'desktop',
  doubao_device_platform: 'desktop',
  client_platform: 'pc_client',
  pkg_type: 'release_version',
  runtime: 'web',
  runtime_version: '3.42.2',
  pc_version: '2.33.5',
  doubao_pc_version: '2.33.5',
  'use-olympus-account': '1',
  language: 'zh',
  region: 'CN',
  sys_region: 'CN',
};

// endpoint()：照原项目。identity 用另一套 query（aid 582478）；
// fp 优先 session.fingerprint，其次 Cookie 里的 s_v_web_id，再是 fp；
// 还会带 chromium_version / channel（有才带）。
function endpoint(route, session) {
  const path = route === 'identity'
    ? '/passport/account/info/v2/'
    : route === 'launch' ? '/alice/user/launch'
    : route === 'detail' ? '/alice/ug/campaign/v3/detail/'
    : route === 'list' ? '/alice/ug/campaign/list/'
    : route === 'claim' ? '/alice/ug/campaign/item/reward/claim/'
    : route;
  const s = session || {};
  const q = route === 'identity'
    ? {
      account_sdk_source: 'web', sdk_version: '2.2.5', aid: '582478', real_aid: '582478',
      device_platform: 'web', samantha_web: '1', 'use-olympus-account': '1',
    }
    : { ...COMMON_QUERY, pc_version: s.clientVersion || '2.33.5', doubao_pc_version: s.clientVersion || '2.33.5' };
  const cookies = new Map(
    (s.cookieHeader || '').split('; ').map((k) => [k.slice(0, k.indexOf('=')), k.slice(k.indexOf('=') + 1)]),
  );
  const extra = {
    device_id: s.deviceId || cookies.get('device_id'),
    web_id: s.webId || cookies.get('web_id'),
    fp: s.fingerprint || cookies.get('s_v_web_id') || cookies.get('fp'),
    chromium_version: s.chromiumVersion,
    channel: s.channel,
  };
  const u = new URL(path, ORIGIN);
  for (const [k, v] of Object.entries({ ...q, ...extra })) {
    if (v) u.searchParams.set(k, v);
  }
  return u.href;
}

// 从 Cookie 字符串里取某个字段
export function cookieValue(cookieHeader, name) {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('=') || '');
  }
  return '';
}

// normalizeSession：照抄原项目 native/services.mjs。
// 输入 Cookie 数组或 cookieHeader 字符串；必须含 sessionid 或 sessionid_ss。
export function normalizeSession(input) {
  let cookieHeader = '';
  let deviceId = '', webId = '', fingerprint = '';
  if (typeof input === 'string') {
    cookieHeader = input;
  } else if (Array.isArray(input)) {
    const parts = [];
    for (const c of input) {
      if (c.domain && !['doubao.com', 'www.doubao.com'].includes(c.domain)) continue;
      if (c.path && c.path !== '/') continue;
      if (c.expires && c.expires * 1000 < Date.now()) continue;
      parts.push(`${c.name}=${c.value}`);
    }
    cookieHeader = parts.join('; ');
  } else if (input && typeof input === 'object') {
    cookieHeader = input.cookieHeader || '';
    deviceId = input.deviceId || '';
    webId = input.webId || '';
    fingerprint = input.fingerprint || '';
  }
  if (cookieHeader.length > 32000) throw new Error('Cookie 过长');
  if (!/^[\x20-\x7E]*$/.test(cookieHeader)) throw new Error('Cookie 含非法字符');
  const sessionid = cookieValue(cookieHeader, 'sessionid');
  const sessionidSs = cookieValue(cookieHeader, 'sessionid_ss');
  if (!sessionid && !sessionidSs) throw new Error('登录快照缺少豆包会话');
  deviceId = deviceId || cookieValue(cookieHeader, 'device_id');
  webId = webId || cookieValue(cookieHeader, 'web_id');
  fingerprint = fingerprint || cookieValue(cookieHeader, 'fp');
  const session = { cookieHeader };
  if (deviceId) session.deviceId = deviceId.slice(0, 512);
  if (webId) session.webId = webId.slice(0, 512);
  if (fingerprint) session.fingerprint = fingerprint.slice(0, 512);
  return session;
}

// data.biz_error：顶层 code=0 时的业务错误（2026-12-12 实测 claim 返回
// {code:0,data:{biz_error:{code:3,message:"领取结果确认中，请稍后重试"},task_status:0}}）。
// 原仓库 upstreamCode 不认这个字段，把失败 claim 当成功，pending 锁死一整天。
export function bizError(body) {
  const b = body?.data?.biz_error;
  if (!b || typeof b !== 'object' || typeof b.code !== 'number' || b.code === 0) return null;
  return { code: b.code, message: typeof b.message === 'string' ? b.message.slice(0, 120) : '' };
}

export function upstreamCode(body) {
  if (!body || typeof body !== 'object') return 0;
  const codes = [];
  if (typeof body.code === 'number') codes.push(String(body.code));
  if (typeof body.error_code === 'number') codes.push(String(body.error_code));
  if (body.data && typeof body.data === 'object' && typeof body.data.error_code === 'number') {
    codes.push(String(body.data.error_code));
  }
  const biz = bizError(body);
  if (biz) codes.push(String(biz.code));
  const hit = codes.find((c) => c === '710022004')
    ?? codes.find((c) => /^\d{1,12}$/.test(c) && Number(c) !== 0);
  return hit === undefined ? 0 : Number(hit);
}

// 错误映射：照原项目 native/protocol.mjs + doubao-client.mjs 的 vendorError()。
// decision 可能是字符串（extra.decision / decision），type=verify 即 710022004。
export function classifyError({ httpStatus, body, error }) {
  let code = body ? upstreamCode(body) : 0;
  let decision = body?.extra?.decision ?? body?.decision;
  if (typeof decision === 'string' && decision.length <= 65536) {
    try { decision = JSON.parse(decision); } catch { decision = null; }
  }
  if (decision?.type === 'verify') code = 710022004;
  if (code === 710022004) return { kind: 'needs_verification', code };
  if (httpStatus === 401) return { kind: 'needs_login', code };
  if (httpStatus === 429) return { kind: 'rate_limited', code };
  if (error) return { kind: 'unknown', code };
  if (code !== 0) return { kind: 'unknown', code };
  return { kind: 'ok', code };
}

function retryAfterMs(res, now = Date.now()) {
  const retry = res.headers?.get?.('retry-after');
  if (retry === null || retry === undefined) return undefined;
  const seconds = Number(retry);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const parsed = Date.parse(retry) - now;
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function request(session, route, body, fetchImpl) {
  const fetchFn = fetchImpl || fetch;
  const method = route === 'identity' ? 'GET' : 'POST';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const headers = {
      Cookie: session.cookieHeader,
      Origin: ORIGIN,
      Referer: `${ORIGIN}/chat/`,
      'Agw-Js-Conv': 'str',
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (session.userAgent) headers['User-Agent'] = session.userAgent;
    let res;
    try {
      res = await fetchFn(endpoint(route, session), {
        method,
        headers,
        redirect: 'error',
        signal: controller.signal,
        ...(method === 'POST' ? { body: JSON.stringify(body || {}) } : {}),
      });
    } catch {
      const err = new Error('连接豆包失败');
      err.kind = 'unknown';
      throw err;
    }
    const text = await res.text();
    if (text.length > 4 * 1024 * 1024) {
      const err = new Error('上游响应超过 4MB');
      err.kind = 'unknown'; err.httpStatus = res.status; err.code = 502;
      throw err;
    }
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      // 非 JSON：HTTP 不 ok 时按状态码分类，否则 502
      if (!res.ok) {
        const cls = classifyError({ httpStatus: res.status, body: null });
        const err = new Error(`上游错误：HTTP ${res.status}`);
        err.kind = cls.kind; err.httpStatus = res.status; err.code = res.status;
        err.retryAfterMs = retryAfterMs(res);
        throw err;
      }
      const err = new Error('上游返回非 JSON 对象');
      err.kind = 'unknown'; err.httpStatus = res.status; err.code = 502;
      throw err;
    }
    const code = upstreamCode(parsed);
    const cls = classifyError({ httpStatus: res.status, body: parsed });
    if (!res.ok || code !== 0 || cls.kind !== 'ok') {
      const biz = bizError(parsed);
      const err = new Error(`上游错误：HTTP ${res.status}，业务码 ${code}${biz?.message ? `，${biz.message}` : ''}`);
      err.kind = cls.kind; err.httpStatus = res.status; err.code = code; err.body = parsed;
      if (biz) { err.bizCode = biz.code; err.bizMessage = biz.message; }
      err.retryAfterMs = retryAfterMs(res);
      throw err;
    }
    return { data: parsed.data ?? parsed, code, httpStatus: res.status, raw: parsed };
  } finally {
    clearTimeout(timer);
  }
}

// dailyTasks()：逐字照原项目。递归 tasks/campaigns/milestones，
// 只收 campaign_code 是字符串且 daily_checkin.checked_in_today 是 boolean 的任务，
// 深度 ≤8、结果 ≤20、按 group:code 去重。
// claimable：task_status===2，或 direct（reward_mode===2 或在 milestones 里）且 status∈{1,4}。
// direct 任务的 claim body 是 {task_id:'', campaign_group_code, campaign_item_code}，
// 普通任务是 {task_id}，不可领则 body=null。
export function dailyTasks(value, group) {
  const results = new Map();
  const visit = (o, current, depth) => {
    if (!o || typeof o !== 'object' || depth > 8 || results.size > 20) return;
    current = o.campaign_group_code || o.campaign_code || current;
    for (const key of ['tasks', 'campaigns', 'milestones']) {
      const list = Array.isArray(o[key]) ? o[key] : [];
      for (const t of list) {
        if (typeof t?.campaign_code !== 'string'
          || typeof t.daily_checkin?.checked_in_today !== 'boolean') continue;
        const g = t.campaign_group_code || current;
        const code = t.campaign_code;
        const direct = Number(t.reward_mode) === 2 || key === 'milestones';
        const status = Number(t.task_status);
        const claimable = status === 2 || (direct && [1, 4].includes(status));
        const body = claimable
          ? (direct
            ? { task_id: '', campaign_group_code: g, campaign_item_code: code }
            : (t.task_id ? { task_id: t.task_id } : null))
          : null;
        results.set(`${g}:${code}`, { group: g, code, checked: t.daily_checkin.checked_in_today, body });
      }
    }
    visit(o.campaign_group, current, depth + 1);
    if (Array.isArray(o.campaign_groups)) for (const c of o.campaign_groups) visit(c, current, depth + 1);
  };
  visit(value?.data || value, group, 0);
  return [...results.values()];
}

async function fetchTasks(session, group, fetchImpl) {
  const route = group === 'pc_incentive_task_mvp_v3' ? 'detail' : 'list';
  const r = await request(session, route, { campaign_group_code: group }, fetchImpl);
  return dailyTasks(r.raw, group);
}

// 单个账号一次签到，逐字照原项目 createDoubaoClient().checkin()。
// opts: { queryOnly, reserve: async () => void, fetchImpl }
// 返回 { status, upstreamCode, ms, retryAfterMs? }，status ∈
// claimed | done | inactive | ineligible | pending | needs_login |
// needs_verification | rate_limited | unknown
// 注意：claim 报错若带 state（needs_login / needs_verification / rate_limited）
// 会直接抛出，不回查；无 state 的报错先记下，回查后再定 claimed/done/pending。
export async function checkin(session, opts = {}) {
  const start = Date.now();
  const fetchImpl = opts.fetchImpl;
  const finish = (status, code = 0, extra = {}) => ({ status, upstreamCode: code, ms: Date.now() - start, ...extra });
  try {
    const l = await request(session, 'launch', {}, fetchImpl);
    const group = l.data?.ug_campaign_info?.campaign_group_code;
    if (typeof group !== 'string' || !group) return finish('inactive');
    const tasks = await fetchTasks(session, group, fetchImpl);
    if (tasks.length !== 1) return finish('inactive');
    const task = tasks[0];
    if (task.checked) return finish('done');
    if (opts.queryOnly) return finish('pending');
    if (!task.body) return finish('ineligible');
    if (opts.reserve) await opts.reserve();
    let err;
    try {
      await request(session, 'claim', task.body, fetchImpl);
    } catch (e) {
      if (e.kind && e.kind !== 'unknown') throw e;
      err = e;
    }
    const after = (await fetchTasks(session, group, fetchImpl))
      .find((t) => t.group === task.group && t.code === task.code);
    return finish(
      after?.checked ? (err ? 'done' : 'claimed') : 'pending',
      err?.code || 0,
      err?.bizMessage ? { bizMessage: err.bizMessage } : {},
    );
  } catch (e) {
    const kind = e.kind || classifyError({ httpStatus: e.httpStatus, body: e.body, error: e }).kind;
    if (['needs_login', 'needs_verification', 'rate_limited'].includes(kind)) {
      return finish(kind, e.code || 0, e.retryAfterMs ? { retryAfterMs: e.retryAfterMs } : {});
    }
    return finish('unknown', e.code || 0);
  }
}

// 身份核验：照原项目 identity()。GET /passport/account/info/v2/（identity 专用 query）。
// user 取 user_id_str（无损字符串），否则安全整数 user_id；无 user 或 message 不是 success 即不通过。
export async function verifyIdentity(session, fetchImpl) {
  try {
    const r = await request(session, 'identity', undefined, fetchImpl);
    const d = r.data || {};
    const user = (typeof d.user_id_str === 'string' && d.user_id_str)
      || (Number.isSafeInteger(d.user_id) ? String(d.user_id) : '');
    if (!user) return { ok: false, identity: '' };
    if (r.raw?.message && r.raw.message !== 'success') return { ok: false, identity: '' };
    const type = typeof d.passport_enterprise_user_type === 'string'
      ? d.passport_enterprise_user_type : '0';
    return { ok: true, identity: `${user}:${type}`, name: (typeof d.name === 'string' && d.name) || '豆包账号' };
  } catch {
    return { ok: false, identity: '' };
  }
}

export { randomBytes };
