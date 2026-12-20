// 即梦（jimeng.jianying.com）每日积分领取。
// 登录：浏览器打开登录页，登录后提取 sessionid / uid_tt 两个 Cookie，
// 之后纯 HTTP 调用领取接口（Sign 头本地计算，无风控签名）。
// 接口与签名参考 MIT 项目 MUOUKK/workbuddy-auto-signin 的 jimeng 适配器。
import { createHash, randomInt } from 'node:crypto';

const ORIGIN = 'https://jimeng.jianying.com';
export const JIMENG_LOGIN_URL = 'https://jimeng.jianying.com/ai-tool/login-embed?title_key=jimeng_landing_welcome_login&source=jimeng_landing_page';

export function jimengSign(uri, deviceTime) {
  return createHash('md5')
    .update(`9e2c|${uri.slice(-7)}|7|5.8.0|${deviceTime}||11ac`)
    .digest('hex');
}

export function newJimengWebId() {
  // 19 位数字 web_id
  let s = String(randomInt(1, 10));
  while (s.length < 19) s += String(randomInt(0, 10));
  return s;
}

function cookieHeader(session) {
  const sid = session.sessionid;
  const now = Math.floor(Date.now() / 1000);
  const parts = [
    `sid_tt=${sid}`,
    `sessionid=${sid}`,
    `sessionid_ss=${sid}`,
    `_tea_web_id=${session.webId}`,
    `sid_guard=${sid}|${now}|5184000|${new Date(now * 1000).toUTCString()}`,
    'store-region=cn-gd',
    'store-region-src=uid',
  ];
  if (session.uidTt) {
    parts.push(`uid_tt=${session.uidTt}`, `uid_tt_ss=${session.uidTt}`);
  }
  return parts.join('; ');
}

async function call(session, path, body, fetchImpl) {
  const deviceTime = Math.floor(Date.now() / 1000);
  const url = `${ORIGIN}${path}?aid=513695&device_platform=web&region=CN&web_id=${session.webId}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Device-Time': String(deviceTime),
      'Sign-Ver': '1',
      Sign: jimengSign(path, deviceTime),
      Appid: '513695',
      Appvr: '5.8.0',
      Pf: '7',
      Origin: ORIGIN,
      Referer: `${ORIGIN}/`,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Cookie: cookieHeader(session),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { http: res.status, json };
}

export async function jimengCheckin(session, { fetchImpl = fetch } = {}) {
  const started = Date.now();
  const done = (status, extra = {}) => ({ status, ms: Date.now() - started, upstreamCode: 0, ...extra });
  let r;
  try {
    r = await call(session, '/commerce/v1/benefits/credit_receive', { time_zone: 'Asia/Shanghai' }, fetchImpl);
  } catch (e) {
    return done('unknown', { bizMessage: `网络错误：${e.message}` });
  }
  if (r.http === 401 || r.http === 403) {
    return done('needs_login', { upstreamCode: r.http, bizMessage: 'sessionid 已失效，请重新扫码登录即梦' });
  }
  const code = String(r.json?.ret ?? r.json?.code ?? '');
  if (code === '4013' || code === '1019') {
    return done('needs_verification', { upstreamCode: Number(code), bizMessage: '触发风控，请手动访问即梦官网一次后重试' });
  }
  if (code === '1006' || code === '5000') return done('done');
  if (code === '0') {
    const quota = Number(r.json?.data?.receive_quota || 0);
    return quota > 0
      ? done('claimed', { credit: quota })
      : done('done', { credit: Number(r.json?.data?.cur_total_credits || 0) || undefined });
  }
  return done('unknown', {
    upstreamCode: Number(code || r.http || 0),
    bizMessage: String(r.json?.errmsg || r.json?.message || `领取接口返回 HTTP ${r.http} code=${code || '-'}`),
  });
}
