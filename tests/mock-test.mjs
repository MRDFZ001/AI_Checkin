// 本地模拟测试：全部用 mock fetch，不联网、不碰真实账号。
// 跑法：DW_STATE_DIR=$(mktemp -d) node tests/mock-test.mjs
// 验证：dailyTasks 解析、checkin 全流程、防重（reserved 后不重发 claim）、
// 错误映射、vault 加密往返、扫码登录的取码/轮询/跳转收 Cookie、日志不含凭证。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkin, dailyTasks, normalizeSession, classifyError, cookieValue, bizError, upstreamCode,
} from '../src/doubao.mjs';
import { loadState, saveState, emptyState } from '../src/vault.mjs';
import {
  generateDeviceParams, decodeQrBytes, getCsrfToken, getQrCode, pollQrConnect,
} from '../src/qr-login.mjs';
import { runOneAccount, beijingNow, validTime } from '../src/run.mjs';
import { chooseQrCandidate, dedupeDoubaoCookies } from '../src/browser-login.mjs';
import {
  buildSamanthaUaOverride, filterAuthCookies, parseLandingResponse,
} from '../src/browser-checkin.mjs';

let passed = 0;
function ok(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }
const jsonRes = (obj, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...extraHeaders } });

const SESSION = normalizeSession('sessionid=mock-session-123; device_id=7000000000000001; web_id=7600000000000000001; fp=verify_x');

// ---------- 1. dailyTasks：照原项目结构解析 ----------
ok('dailyTasks 解析任务并算出 claim body', () => {
  const payload = { data: { tasks: [
    { campaign_code: 'daily_checkin', campaign_group_code: 'g1', task_status: 2, reward_mode: 1, task_id: 't1', daily_checkin: { checked_in_today: false } },
    { campaign_code: 'other', task_status: 2, daily_checkin: { checked_in_today: false } }, // 无 campaign_code? 有，这里留着
  ] } };
  const tasks = dailyTasks(payload, 'g1');
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks[0].body, { task_id: 't1' });
});
ok('dailyTasks：direct 任务（reward_mode=2）body 带空 task_id', () => {
  const payload = { data: { tasks: [
    { campaign_code: 'c1', campaign_group_code: 'g1', task_status: 1, reward_mode: 2, daily_checkin: { checked_in_today: false } },
  ] } };
  const [t] = dailyTasks(payload, 'g1');
  assert.deepEqual(t.body, { task_id: '', campaign_group_code: 'g1', campaign_item_code: 'c1' });
});
ok('dailyTasks：不可领任务 body 为 null', () => {
  const payload = { data: { tasks: [
    { campaign_code: 'c1', campaign_group_code: 'g1', task_status: 0, reward_mode: 1, task_id: 't1', daily_checkin: { checked_in_today: false } },
  ] } };
  const [t] = dailyTasks(payload, 'g1');
  assert.equal(t.body, null);
});

// ---------- 2. checkin 全流程（mock） ----------
function makeCheckinMock() {
  let checked = false;
  let claimCalls = 0;
  const fetchMock = async (url) => {
    if (url.includes('/alice/user/launch')) {
      return jsonRes({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'pc_incentive_task_mvp_v3' } } });
    }
    if (url.includes('/alice/ug/campaign/v3/detail/')) {
      return jsonRes({ code: 0, data: { tasks: [
        { campaign_code: 'daily_checkin', campaign_group_code: 'pc_incentive_task_mvp_v3', task_status: 2, reward_mode: 1, task_id: 't1', daily_checkin: { checked_in_today: checked } },
      ] } });
    }
    if (url.includes('/alice/ug/campaign/item/reward/claim/')) {
      claimCalls++;
      checked = true; // 领完即视为已签到
      return jsonRes({ code: 0, data: {} });
    }
    throw new Error(`mock 未覆盖的 URL：${url}`);
  };
  return { fetchMock, get claimCalls() { return claimCalls; }, get checked() { return checked; } };
}

const mock = makeCheckinMock();
const r1 = await checkin(SESSION, { fetchImpl: mock.fetchMock, reserve: () => {} });
ok('checkin：未签到 → claim → 回查确认 = claimed', () => {
  assert.equal(r1.status, 'claimed');
  assert.equal(mock.claimCalls, 1);
});
const r2 = await checkin(SESSION, { fetchImpl: mock.fetchMock });
ok('checkin：已签到 → done，不再 claim', () => {
  assert.equal(r2.status, 'done');
  assert.equal(mock.claimCalls, 1);
});
const r3 = await checkin(SESSION, { fetchImpl: mock.fetchMock, queryOnly: true });
ok('checkin：queryOnly 且已签到 → done', () => {
  assert.equal(r3.status, 'done');
});
ok('checkin：launch 无活动组 → inactive', async () => {
  const f = async (url) => jsonRes(url.includes('/alice/user/launch')
    ? { code: 0, data: { ug_campaign_info: {} } }
    : { code: 0, data: {} });
  const r = await checkin(SESSION, { fetchImpl: f });
  assert.equal(r.status, 'inactive');
});

// ---------- 2b. biz_error：claim 顶层 code=0 但业务失败（2026-12-12 实测） ----------
ok('bizError/upstreamCode 认 data.biz_error.code=3', () => {
  const body = { code: 0, data: { biz_error: { code: 3, message: '领取结果确认中，请稍后重试' }, task_status: 0 } };
  assert.equal(bizError(body).code, 3);
  assert.equal(upstreamCode(body), 3);
  assert.equal(bizError({ code: 0, data: {} }), null);
});
{
  let claimCalls = 0;
  const fetchMock = async (url) => {
    if (url.includes('/alice/user/launch')) return jsonRes({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'pc_incentive_task_mvp_v3' } } });
    if (url.includes('/alice/ug/campaign/v3/detail/')) return jsonRes({ code: 0, data: { tasks: [
      { campaign_code: 'daily_signin', campaign_group_code: 'pc_incentive_task_mvp_v3', task_status: 1, reward_mode: 2, daily_checkin: { checked_in_today: false } },
    ] } });
    if (url.includes('/alice/ug/campaign/item/reward/claim/')) {
      claimCalls++;
      return jsonRes({ code: 0, data: { biz_error: { code: 3, message: '领取结果确认中，请稍后重试', toast_status: 'warning' }, task_status: 0 } });
    }
    throw new Error(`mock 未覆盖的 URL：${url}`);
  };
  const r = await checkin(SESSION, { fetchImpl: fetchMock, reserve: () => {} });
  ok('checkin：claim biz_error → pending 且 upstream=3、带 bizMessage', () => {
    assert.equal(r.status, 'pending');
    assert.equal(r.upstreamCode, 3);
    assert.match(r.bizMessage, /确认中/);
    assert.equal(claimCalls, 1);
  });
  // runOneAccount：pending 未到 60 分钟只回查不重提，到点才重试
  const dir = mkdtempSync(join(tmpdir(), 'doubao-pending-'));
  const state = emptyState();
  const account = { id: 'a1', alias: '测试号', enabled: true, auto: true, state: 'ready', session: SESSION, lastCheckin: null, reserved: false, failureAt: 0, upstreamCode: 0, retryAt: 0 };
  state.accounts.push(account); saveState(state, dir);
  const t0 = Date.now();
  const p1 = await runOneAccount(state, account, dir, { fetchImpl: fetchMock, now: t0 });
  const p2 = await runOneAccount(state, account, dir, { fetchImpl: fetchMock, now: t0 + 60000 });
  const p3 = await runOneAccount(state, account, dir, { fetchImpl: fetchMock, now: t0 + 61 * 60000 });
  ok('runOneAccount：pending 60 分钟内不重提 claim，到点限次重试', () => {
    assert.equal(p1.status, 'pending'); assert.equal(p2.status, 'pending'); assert.equal(p3.status, 'pending');
    assert.equal(claimCalls, 3, '首次 + 到点重试共 2 次（加上面 checkin 直测 1 次）');
    assert.equal(account.lastCheckin.attempts, 2);
    assert.ok(account.lastCheckin.nextRetryAt > t0 + 61 * 60000);
  });
}

// ---------- 3. 错误映射 ----------
ok('classifyError：401→needs_login，429→rate_limited，710022004→needs_verification', () => {
  assert.equal(classifyError({ httpStatus: 401, body: { code: 0 } }).kind, 'needs_login');
  assert.equal(classifyError({ httpStatus: 429, body: { code: 0 } }).kind, 'rate_limited');
  assert.equal(classifyError({ httpStatus: 429, body: { code: 710022004 } }).kind, 'needs_verification');
  assert.equal(classifyError({ httpStatus: 429, body: { decision: { type: 'verify' } } }).kind, 'needs_verification');
  assert.equal(classifyError({ httpStatus: 429, body: { extra: { decision: JSON.stringify({ type: 'verify' }) } } }).kind, 'needs_verification');
});

// ---------- 4. normalizeSession ----------
ok('normalizeSession：缺 sessionid 和 sessionid_ss 报错', () => {
  assert.throws(() => normalizeSession('ttwid=abc; device_id=1'), /缺少豆包会话/);
  const s = normalizeSession('sessionid_ss=ss-xyz; device_id=7000000000000001');
  assert.equal(cookieValue(s.cookieHeader, 'sessionid_ss'), 'ss-xyz');
});

// ---------- 5. vault 加密往返 ----------
ok('vault：加密保存后解密还原，盘上是密文', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-vault-'));
  const state = emptyState();
  state.accounts.push({ id: 'a1', alias: '测试号', session: { cookieHeader: 'sessionid=secret-value' } });
  saveState(state, dir);
  const raw = readFileSync(join(dir, 'vault.json'), 'utf8');
  assert.ok(!raw.includes('secret-value'), 'vault.json 明文里不应出现 Cookie');
  assert.ok(!raw.includes('测试号'), 'vault.json 明文里不应出现别名');
  const loaded = loadState(dir);
  assert.equal(loaded.accounts[0].session.cookieHeader, 'sessionid=secret-value');
  assert.equal(loaded.accounts[0].alias, '测试号');
});

// ---------- 6. runOneAccount：防重 + 日志不含凭证 ----------
ok('runOneAccount：reserved 后只回查、不重发 claim；日志不含 Cookie', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-run-'));
  const state = emptyState();
  const account = {
    id: 'a1', alias: '测试号', enabled: true, auto: true, state: 'ready',
    session: SESSION, lastCheckin: null, reserved: false,
    failureAt: 0, upstreamCode: 0, retryAt: 0,
  };
  state.accounts.push(account);
  saveState(state, dir);
  const m = makeCheckinMock();
  const res1 = await runOneAccount(state, account, dir, { fetchImpl: m.fetchMock });
  assert.equal(res1.status, 'claimed');
  assert.equal(m.claimCalls, 1);
  // 模拟 claim 已提交、回查前崩溃：reserved=true，下次只回查
  const { day } = beijingNow();
  account.lastCheckin = { day, status: 'pending', reserved: true, at: Date.now() };
  const res2 = await runOneAccount(state, account, dir, { fetchImpl: m.fetchMock });
  assert.equal(res2.status, 'done');
  assert.equal(m.claimCalls, 1, 'reserved 后绝不能重发 claim');
  const logFile = join(dir, 'logs', `checkin-${day}.log`);
  assert.ok(existsSync(logFile));
  const logText = readFileSync(logFile, 'utf8');
  assert.ok(!logText.includes('mock-session-123'), '日志里不应出现 Cookie');
  assert.ok(logText.includes('"status":"claimed"'), '日志应有 claimed 记录');
});

// ---------- 7. 扫码登录（mock） ----------
ok('generateDeviceParams：fp/device_id/web_id 格式与范围', () => {
  const p = generateDeviceParams();
  assert.ok(/^verify_[A-Za-z0-9]{8}_[A-Za-z0-9]{4}_[A-Za-z0-9]{4}_[A-Za-z0-9]{4}_[A-Za-z0-9]{12}$/.test(p.fp));
  const d = BigInt(p.device_id);
  assert.ok(d >= 7000000000000000n && d < 8000000000000000n);
  const w = BigInt(p.web_id);
  assert.ok(w >= 7600000000000000000n && w < 7700000000000000000n);
});
ok('decodeQrBytes：三种形态（裸 base64 / data: / http）', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual(decodeQrBytes(png.toString('base64')), png);
  assert.deepEqual(decodeQrBytes(`data:image/png;base64,${png.toString('base64')}`), png);
  assert.equal(decodeQrBytes('http://example.com/qr.png'), null);
});
ok('扫码登录 mock：取码 → 轮询 new/scanned/confirmed → 跳转链收齐 sessionid', async () => {
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  let pollCount = 0;
  const fetchMock = async (url) => {
    if (url === 'https://www.doubao.com/') {
      return new Response('{}', { status: 200, headers: { 'set-cookie': 'passport_csrf_token=csrf-mock; Path=/' } });
    }
    if (url.includes('/passport/web/get_qrcode/')) {
      return jsonRes({ error_code: 0, message: 'success', data: { token: 'qr-token-1', qrcode: pngB64 } });
    }
    if (url.includes('/passport/web/check_qrconnect/')) {
      pollCount++;
      if (pollCount === 1) return jsonRes({ error_code: 0, message: 'success', data: { status: 'new' } });
      if (pollCount === 2) return jsonRes({ error_code: 0, message: 'success', data: { status: 'scanned' } });
      return jsonRes({ error_code: 0, message: 'success', data: { status: 'confirmed', redirect_url: 'https://www.doubao.com/passport/sso/login/?x=1' } });
    }
    if (url.includes('/passport/sso/login/')) {
      const h = new Headers();
      h.append('set-cookie', 'sessionid=mock-session-999; Path=/; Domain=.doubao.com');
      h.append('set-cookie', 'ttwid=mock-ttwid; Path=/');
      return new Response('', { status: 302, headers: h });
    }
    if (url === 'https://www.doubao.com/passport/sso/login/?x=1') throw new Error('不应重复请求');
    return new Response('{}', { status: 200 });
  };
  // 注意：mock 里跳转终点是同一 URL 时会循环，这里用状态区分：第二次命中同一 URL 返回 200
  let redirectHit = 0;
  const fetchMock2 = async (url) => {
    if (url.includes('/passport/sso/login/')) {
      redirectHit++;
      if (redirectHit === 1) {
        const h = new Headers();
        h.append('set-cookie', 'sessionid=mock-session-999; Path=/; Domain=.doubao.com');
        h.set('location', 'https://www.doubao.com/chat/');
        return new Response('', { status: 302, headers: h });
      }
      return new Response('{}', { status: 200 });
    }
    return fetchMock(url);
  };
  const cookies = {};
  const csrf = await getCsrfToken(cookies, fetchMock2);
  assert.equal(csrf, 'csrf-mock');
  const { token, qrBytes } = await getQrCode(csrf, cookies, fetchMock2);
  assert.equal(token, 'qr-token-1');
  assert.deepEqual(qrBytes, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const seen = [];
  const result = await pollQrConnect(token, csrf, cookies, fetchMock2, (s) => seen.push(s));
  assert.equal(result.status, 'confirmed');
  assert.equal(result.sessionid, 'mock-session-999');
  assert.deepEqual(seen, ['waiting_scan', 'scanned', 'confirmed']);
});

ok('扫码 2156：刷新一次 CSRF 后连续 3 次止损，不干等 120 秒', async () => {
  let polls = 0; let csrfRefreshes = 0;
  const fetchMock = async (url) => {
    if (url.includes('/passport/safe/csrf_token/')) {
      csrfRefreshes++;
      return jsonRes({ error_code: 0, message: 'success', data: { passport_csrf_token: 'csrf-new' } });
    }
    if (url.includes('/passport/web/check_qrconnect/')) {
      polls++;
      if (polls === 1) return jsonRes({ error_code: 0, message: 'success', data: { status: 'new', captcha: '', desc_url: '', description: '', error_code: 0, extra: '', scan_app_id: 0 } });
      return jsonRes({ message: 'error', data: { captcha: '', desc_url: '', description: '服务繁忙，请刷新页面或清除缓存后重试', error_code: 2156 } });
    }
    return new Response('{}', { status: 200 });
  };
  const result = await pollQrConnect('tok', 'csrf-old', {}, fetchMock, () => {});
  assert.equal(result.status, 'error');
  assert.match(result.error, /2156/);
  assert.equal(polls, 4); // 1 次 new + 3 次 2156
  assert.equal(csrfRefreshes, 1);
});

// ---------- 8. 时间工具 ----------
ok('beijingNow / validTime', () => {
  const { day, time } = beijingNow();
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(time, /^\d{2}:\d{2}$/);
  assert.equal(validTime('09:30'), true);
  assert.equal(validTime('24:00'), false);
  assert.equal(validTime('9:30'), false);
});


// ---------- 9. 浏览器扫码登录纯函数 ----------
ok('chooseQrCandidate：挑近正方形带 qr 线索的候选，过滤小图标和横幅', () => {
  const best = chooseQrCandidate([
    { tag: 'img', x: 0, y: 0, width: 32, height: 32, className: 'logo', srcKind: 'url', srcLen: 50 },
    { tag: 'img', x: 0, y: 0, width: 800, height: 200, className: 'banner', srcKind: 'url', srcLen: 50 },
    { tag: 'canvas', x: 500, y: 300, width: 220, height: 220, className: 'qr-code', parentText: '扫码登录', srcKind: '', srcLen: 0 },
    { tag: 'img', x: 100, y: 100, width: 200, height: 200, className: 'avatar', srcKind: 'url', srcLen: 80 },
  ]);
  assert.equal(best.className, 'qr-code');
  assert.equal(chooseQrCandidate([]), null);
});
ok('dedupeDoubaoCookies：只留 doubao 域，同名优先 www/path=/，过期丢弃', () => {
  const out = dedupeDoubaoCookies([
    { name: 'sessionid', value: 'old', domain: '.doubao.com', path: '/', expires: 9999999999 },
    { name: 'sessionid', value: 'new', domain: 'www.doubao.com', path: '/', expires: 9999999999 },
    { name: 'ttwid', value: 't1', domain: '.doubao.com', path: '/', expires: 9999999999 },
    { name: 'evil', value: 'x', domain: '.example.com', path: '/', expires: 9999999999 },
    { name: 'gone', value: 'x', domain: 'www.doubao.com', path: '/', expires: 1000000000 },
  ]);
  const map = Object.fromEntries(out.map((c) => [c.name, c.value]));
  assert.deepEqual(map, { sessionid: 'new', ttwid: 't1' });
  assert.ok(out.every((c) => c.domain === 'www.doubao.com' && c.path === '/'));
  // 去重结果可直接喂 normalizeSession
  const s = normalizeSession(out);
  assert.equal(cookieValue(s.cookieHeader, 'sessionid'), 'new');
});

// ---------- 10. 浏览器活动页签到纯函数 ----------
ok('buildSamanthaUaOverride：UA 带 SamanthaDoubao 且与 Chrome 版本对齐', () => {
  const o = buildSamanthaUaOverride('158.0.8127.107');
  assert.match(o.userAgent, /Chrome\/158\.0\.8127\.107 .*SamanthaDoubao\/2\.38\.16$/);
  assert.equal(o.platform, 'Win32');
  assert.equal(o.userAgentMetadata.fullVersion, '158.0.8127.107');
  assert.equal(o.userAgentMetadata.platform, 'Windows');
});
ok('filterAuthCookies：只同步鉴权 Cookie，不覆盖 msToken/ttwid', () => {
  const out = filterAuthCookies('sessionid=a; sessionid_ss=b; msToken=c; ttwid=d; s_v_web_id=e; uid_tt=123');
  assert.deepEqual(out.map((c) => c.name), ['sessionid', 'sessionid_ss', 'uid_tt']);
});
ok('parseLandingResponse：signed/already/risk/biz 分类', () => {
  assert.equal(parseLandingResponse(JSON.stringify({ code: 0, data: { checked_in: true, reward_amount: 200 } })).kind, 'signed');
  assert.equal(parseLandingResponse(JSON.stringify({ code: 0, data: { idempotent: true } })).kind, 'already');
  assert.equal(parseLandingResponse(JSON.stringify({ code: 0, data: { biz_error: { code: 4 } } })).kind, 'already');
  assert.equal(parseLandingResponse(JSON.stringify({ code: 710010702 })).kind, 'risk_blocked');
  const biz = parseLandingResponse(JSON.stringify({ code: 0, data: { biz_error: { code: 3, message: '领取结果确认中，请稍后重试' } } }));
  assert.equal(biz.kind, 'biz_error'); assert.equal(biz.code, 3);
});

console.log(`\n全部 ${passed} 项模拟测试通过（mock，不联网、无真实账号）。`);
