import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CdpPipe, chromiumPath, startXvfb, sleep } from './browser-login.mjs';

// 浏览器活动页签到（2026-12-12 调研后改路）：
// - 旧路 POST /alice/ug/campaign/item/reward/claim/ 直调恒回 biz_error 3
//   「领取结果确认中」，magpie-doubao-work-auth 实测同结论：Web 会话代签拿不到。
// - 官方活动页前端实际调 POST /alice/ug/campaign/landing/checkin {scene}，
//   但裸 HTTP 调恒回 710010702，且失败写入可能吃掉当天额度（magpie 实测），
//   绝不能裸调、绝不能高频重试。
// - 能跑通的项目（tututashu/doubao-auto-checkin、dsh-doubao-signin、
//   dsh-doubao-dock）共同做法：真 Chromium 打开官方活动页，UA 带
//   SamanthaDoubao/<ver> 过前端门禁，由页面 bdms.js/webmssdk 现场生成
//   a_bogus/msToken 签名，CDP 真实鼠标点击「立即签到」按钮，
//   持久化 profile（一号一个），失败限次（每天最多 2-3 次、间隔 1 小时+）。
export const ACTIVITY_URL = process.env.DOUBAO_ACTIVITY_URL
  || 'https://www.doubao.com/pc/agent-explore?enter_method=fixed_entry';
export const SAMANTHA_VERSION = process.env.DOUBAO_SAMANTHA_VERSION || '2.38.16';
export const LANDING_PATH = '/alice/ug/campaign/landing/checkin';
export const RISK_BLOCKED_CODE = 710010702;

// UA 必须与真实 Chromium 版本对齐（bdms 一致性检查），只追加 SamanthaDoubao 标识。
export function buildSamanthaUaOverride(chromeVersion, samanthaVersion = SAMANTHA_VERSION) {
  const full = /^[\d.]+$/.test(String(chromeVersion || '')) ? String(chromeVersion) : '131.0.0.0';
  const major = full.split('.')[0];
  return {
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${full} Safari/537.36 SamanthaDoubao/${samanthaVersion}`,
    acceptLanguage: 'zh-CN,zh;q=0.9',
    platform: 'Win32',
    userAgentMetadata: {
      brands: [
        { brand: 'Not(A:Brand', version: '99' },
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
      ],
      fullVersionList: [
        { brand: 'Not(A:Brand', version: '99.0.0.0' },
        { brand: 'Chromium', version: full },
        { brand: 'Google Chrome', version: full },
      ],
      fullVersion: full,
      platform: 'Windows',
      platformVersion: '15.0.0',
      architecture: 'x86',
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  };
}

// 只同步登录鉴权 Cookie 进持久 profile，msToken/ttwid/s_v_web_id 等
// 反爬活体 Cookie 留给页面 SDK 自己维护，不拿旧快照覆盖。
export const AUTH_COOKIE_ALLOW = new Set([
  'sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard', 'uid_tt', 'uid_tt_ss',
  'odin_tt', 'passport_csrf_token', 'passport_csrf_token_default',
  'passport_auth_status', 'passport_auth_status_ss',
  'store-region', 'store-region-src', 'sid_ucp_v1', 'ssid_ucp_v1',
]);

export function filterAuthCookies(cookieHeader = '') {
  const out = [];
  for (const pair of String(cookieHeader || '').split(';')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name && value && AUTH_COOKIE_ALLOW.has(name)) out.push({ name, value });
  }
  return out;
}

// landing/checkin 响应分类。biz_error 4 = 服务端已发放（已签）。
export function parseLandingResponse(text) {
  let json = null;
  try { json = JSON.parse(text || ''); } catch { /* ignore */ }
  if (!json || typeof json !== 'object') return { kind: 'unknown', code: 0 };
  const code = Number(json.code) || 0;
  const biz = json.data?.biz_error;
  if (code === RISK_BLOCKED_CODE) return { kind: 'risk_blocked', code };
  if (code === 710022004) return { kind: 'needs_verification', code };
  if (biz && String(biz.code) === '4') return { kind: 'already', code: 4 };
  if (biz) {
    return {
      kind: 'biz_error',
      code: Number(biz.code) || 0,
      message: String(biz.message || '').slice(0, 120),
    };
  }
  if (code === 0 && json.data?.checked_in === true) {
    return {
      kind: 'signed', code: 0,
      reward: Number(json.data.reward_amount) || 0,
      days: Number(json.data.continuous_days) || 0,
    };
  }
  if (code === 0 && json.data?.idempotent === true) return { kind: 'already', code: 0 };
  if (code !== 0) return { kind: 'unknown', code };
  return { kind: 'unconfirmed', code: 0 };
}

const CARD_EXPR = `(() => {
  const text = String(document.body?.innerText || '');
  const card = document.querySelector('[data-reward-code="daily_signin"]');
  const base = {
    href: location.href,
    clientOnly: text.includes('仅支持在豆包电脑版参与'),
    regionBan: location.pathname.includes('region-ban'),
    loginWall: /扫码登录|手机号登录/.test(text) && !card,
    cardFound: Boolean(card),
    textLen: text.length,
  };
  if (!card) return JSON.stringify({ ...base, canSign: false, rewarded: false });
  const btns = [...card.querySelectorAll('button, [role="button"]')];
  const signBtn = btns.find((b) => /签到|领取/.test(b.innerText || '')
    && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
  const rewarded = Boolean(card.querySelector('[class*="rewarded"], [class*="claimed"]'))
    || (!signBtn && /已签到|已领取/.test(card.innerText || ''));
  if (signBtn) {
    signBtn.scrollIntoView({ block: 'center', inline: 'center' });
    const r = signBtn.getBoundingClientRect();
    return JSON.stringify({
      ...base, canSign: true, rewarded: false,
      x: r.left + r.width / 2, y: r.top + r.height / 2,
      label: String(signBtn.innerText || '').trim().slice(0, 40),
      cardText: String(card.innerText || '').replace(/\\s+/g, ' ').slice(0, 200),
    });
  }
  return JSON.stringify({
    ...base, canSign: false, rewarded,
    cardText: String(card.innerText || '').replace(/\\s+/g, ' ').slice(0, 200),
  });
})()`;

function logStage(stage, extra = {}) {
  console.log(`[browser-checkin] ${JSON.stringify({ stage, ...extra })}`);
}

// browserCheckin(session, { profileDir, probeOnly, timeoutMs, reserve })
// probeOnly=true：只打开活动页确认签到卡/按钮状态，绝不点击（不提交 landing）。
// 返回与 doubao.mjs checkin() 同形：{ status, upstreamCode, ms, bizMessage? }
// status: claimed | done | pending | inactive | ineligible |
//         needs_login | needs_verification | rate_limited | unknown
export async function browserCheckin(session, opts = {}) {
  const start = Date.now();
  const finish = (status, code = 0, extra = {}) => ({
    status, upstreamCode: code, ms: Date.now() - start, via: 'browser', ...extra,
  });
  const exe = chromiumPath();
  if (!exe) return finish('unknown', 0, { bizMessage: '容器里找不到 Chromium' });
  const profileDir = opts.profileDir || join('/tmp', 'ai-checkin-profile');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const timeoutMs = opts.timeoutMs || 60000;

  const xvfb = await startXvfb();
  const headed = Boolean(xvfb || process.env.DISPLAY);
  const args = [
    ...(headed ? [] : ['--headless=new']),
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-blink-features=AutomationControlled',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,900',
    '--lang=zh-CN',
    '--remote-debugging-pipe',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
  const proc = spawn(exe, args, {
    env: { ...process.env, ...(xvfb ? { DISPLAY: xvfb.display } : {}), HOME: process.env.HOME || '/tmp' },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', () => {});
  const cdp = new CdpPipe(proc);
  let sessionId;
  const send = (method, params, timeout) => cdp.send(method, params, sessionId, timeout);
  const cleanup = async () => {
    try { await cdp.send('Browser.close', {}, undefined, 3000); } catch { /* ignore */ }
    await sleep(300);
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    if (xvfb) { try { xvfb.proc.kill('SIGKILL'); } catch { /* ignore */ } }
    // profile 持久保留（一号一个），不删
  };

  try {
    const version = await cdp.send('Browser.getVersion');
    const product = String(version.product || 'Chrome/0.0.0.0');
    const chromeVer = (product.match(/\/([\d.]+)/) || [])[1] || '131.0.0.0';
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = (targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) return finish('unknown', 0, { bizMessage: 'Chromium 没有 page target' });
    ({ sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: pageTarget.targetId, flatten: true,
    }));

    // 严禁 Runtime.enable（bdms 控制台探针）；Runtime.evaluate 不需要它。
    await send('Page.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await send('Emulation.setUserAgentOverride', buildSamanthaUaOverride(chromeVer));

    // CDP 协议层捕获 landing/checkin 响应，零页面 JS 注入/hook。
    const pendingReqs = new Map();
    let landingResp = null;
    cdp.onEvent('Network.requestWillBeSent', (params) => {
      if (String(params?.request?.url || '').includes(LANDING_PATH)) {
        pendingReqs.set(params.requestId, { status: 0 });
      }
    });
    cdp.onEvent('Network.responseReceived', (params) => {
      const rec = pendingReqs.get(params.requestId);
      if (rec) rec.status = Number(params?.response?.status || 0);
    });
    cdp.onEvent('Network.loadingFinished', async (params) => {
      const rec = pendingReqs.get(params.requestId);
      if (!rec) return;
      try {
        const body = await cdp.send('Network.getResponseBody', { requestId: params.requestId }, sessionId, 5000);
        const text = body?.base64Encoded
          ? Buffer.from(body.body, 'base64').toString('utf8')
          : String(body?.body || '');
        landingResp = { status: rec.status, text: text.slice(0, 4000) };
      } catch { /* 走页面状态复核 */ }
    });

    for (const { name, value } of filterAuthCookies(session.cookieHeader)) {
      await send('Network.setCookie', {
        name, value, domain: '.doubao.com', path: '/', secure: true,
      }).catch(() => {});
    }

    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) return null;
      try { return JSON.parse(r.result?.value || 'null'); } catch { return null; }
    };

    await send('Page.navigate', { url: ACTIVITY_URL });
    logStage('navigated', { headed, product, probeOnly: Boolean(opts.probeOnly) });

    let card = null;
    const deadline = Date.now() + Math.min(timeoutMs, 40000);
    let step = 0;
    while (Date.now() < deadline) {
      await sleep(800);
      step += 1;
      // 页面加载期自然鼠标轨迹，预热 bdms 行为采集
      await send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: 220 + (step * 47) % 480, y: 170 + (step * 31) % 300,
      }).catch(() => {});
      card = await evaluate(CARD_EXPR).catch(() => null);
      if (!card) continue;
      if (card.regionBan) return finish('unknown', 0, { bizMessage: '活动页地区限制' });
      if (card.cardFound) break;
      if (card.clientOnly && step > 6) break;
      if (card.loginWall && step > 10) break;
    }
    if (!card) return finish('unknown', 0, { bizMessage: '活动页打开失败' });
    logStage('card', {
      cardFound: card.cardFound, canSign: card.canSign, rewarded: card.rewarded,
      clientOnly: card.clientOnly, loginWall: card.loginWall,
      label: card.label || '', cardText: card.cardText || '',
    });
    if (card.loginWall && !card.cardFound) return finish('needs_login');
    if (!card.cardFound) {
      return finish(card.clientOnly ? 'ineligible' : 'inactive', 0, {
        bizMessage: card.clientOnly ? '活动页提示仅支持豆包电脑版参与' : '活动页没找到每日签到卡',
      });
    }
    if (!card.canSign && card.rewarded) return finish('done');
    if (!card.canSign) return finish('ineligible', 0, { bizMessage: '签到卡无可点击按钮' });
    if (opts.probeOnly) {
      return finish('pending', 0, {
        probe: true,
        bizMessage: `探针：签到按钮可见（${card.label || '签到'}），未点击`,
      });
    }

    // 真点击前记账（attempts），点击只发生一次。
    if (opts.reserve) await opts.reserve();
    await sleep(600);
    // 平滑鼠标轨迹到按钮
    const fromX = 260; const fromY = 195;
    for (let i = 1; i <= 8; i++) {
      const t = i / 8;
      const ease = 1 - (1 - t) * (1 - t);
      await send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(fromX + (card.x - fromX) * ease),
        y: Math.round(fromY + (card.y - fromY) * ease),
      }).catch(() => {});
      await sleep(50);
    }
    await sleep(120);
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: card.x, y: card.y, button: 'left', clickCount: 1,
    });
    await sleep(75);
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: card.x, y: card.y, button: 'left', clickCount: 1,
    });
    logStage('clicked', { label: card.label || '' });

    const settleDeadline = Date.now() + 12000;
    while (Date.now() < settleDeadline && !landingResp) await sleep(350);
    if (landingResp?.text) {
      const parsed = parseLandingResponse(landingResp.text);
      logStage('landing-response', { kind: parsed.kind, code: parsed.code });
      if (parsed.kind === 'signed') return finish('claimed', 0, { reward: parsed.reward, days: parsed.days });
      if (parsed.kind === 'already') return finish('done', parsed.code);
      if (parsed.kind === 'risk_blocked') {
        return finish('pending', parsed.code, {
          bizMessage: 'landing 风控拒绝 710010702，冷却后限次重试，不要猛点',
        });
      }
      if (parsed.kind === 'needs_verification') return finish('needs_verification', parsed.code);
      if (parsed.kind === 'biz_error') {
        return finish('pending', parsed.code, { bizMessage: parsed.message || '领取业务拒绝' });
      }
    }
    // 无响应体时看页面卡片是否变已签
    await sleep(1500);
    const after = await evaluate(CARD_EXPR).catch(() => null);
    if (after && !after.canSign && after.rewarded) return finish('claimed');
    return finish('pending', 0, { bizMessage: '已点击签到按钮，未能确认结果，限次回查' });
  } catch (e) {
    return finish('unknown', 0, { bizMessage: String(e.message || e).slice(0, 200) });
  } finally {
    await cleanup();
  }
}
