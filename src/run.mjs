import { randomInt, randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync,
  readdirSync, appendFileSync, openSync, closeSync, rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  stateDir, loadState, saveState, newAccountId, findAccount,
  addAccount, removeAccount, appendRecord,
} from './vault.mjs';
import {
  checkin, normalizeSession, verifyIdentity, cookieValue,
} from './doubao.mjs';
import {
  getCsrfToken, getQrCode, pollQrConnect, generateDeviceParams,
} from './qr-login.mjs';
import { browserLogin } from './browser-login.mjs';
import { browserCheckin } from './browser-checkin.mjs';
import { notifyCheckin, sendTestMail, mailConfig } from './mail.mjs';
import { PLATFORMS, platformName, isPlatformId } from './platforms/index.mjs';
import { parseWorkbuddyCredential, workbuddyCheckin } from './platforms/workbuddy.mjs';
import { qoderCheckin, createQoderAuthorization, pollQoderToken } from './platforms/qoder.mjs';
import { qrPng } from './qr.mjs';
import { createServer } from 'node:http';
import { jimengCheckin, JIMENG_LOGIN_URL, newJimengWebId } from './platforms/jimeng.mjs';
import {
  createTraeIdentity, createPkce, buildTraeAuthUrl, parseTraeCallback,
  exchangeTraeAuthCode, traeCheckin,
} from './platforms/trae.mjs';
import { BROWSER_PLATFORMS, browserPlatformCheckin, browserPlatformLogin } from './platforms/browser-platforms.mjs';
import { browserWaitLogin, cookieValue as browserCookieValue } from './platforms/browser.mjs';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY_MS = 24 * 60 * 60 * 1000;
// pending 不能锁死一整天，也不能高频重试加重风控：
// 别人项目（dsh-doubao-dock/shuanglongdujian）口径是间隔 1 小时+、每天最多 2-3 次。
export const PENDING_RETRY_MS = 60 * 60 * 1000;
export const MAX_CLAIM_ATTEMPTS_PER_DAY = 3;

export function pendingRetryDue(lastCheckin, now = Date.now()) {
  if (!lastCheckin || lastCheckin.status !== 'pending') return true;
  if ((lastCheckin.attempts || 0) >= MAX_CLAIM_ATTEMPTS_PER_DAY) return false;
  const next = lastCheckin.nextRetryAt || ((lastCheckin.at || 0) + PENDING_RETRY_MS);
  return now >= next;
}

// 北京时间：Intl 取 {day:"YYYY-MM-DD", time:"HH:MM"}（照原项目 core.mjs 的 dayTime()）
export function beijingNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  const time = `${get('hour')}:${get('minute')}`;
  const timeSec = `${time}:${get('second')}`;
  return { day, time, timeSec };
}

export function validTime(t) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(t || '');
}

// 生效的签到时间：环境变量 CHECKIN_TIME（HH:MM）优先，其次 vault 里 set-time 存的值。
export function effectiveTime(state) {
  return validTime(process.env.CHECKIN_TIME) ? process.env.CHECKIN_TIME : state.time;
}

function logDir(dir) { return join(dir, 'logs'); }

function logLine(dir, entry) {
  const d = logDir(dir);
  mkdirSync(d, { recursive: true });
  const { day } = beijingNow();
  const line = JSON.stringify({ day, ...entry }) + '\n';
  appendFileSync(join(d, `checkin-${day}.log`), line);
  // docker logs 可见的单行摘要（绝不含凭证）
  console.log(`[${entry.time || ''}] ${entry.alias || ''} ${entry.status || ''} upstream=${entry.upstream_code ?? ''} ms=${entry.ms ?? ''}`);
}

// 保留 30 天日志，serve 启动时删旧文件
export function pruneLogs(dir, keepDays = 30) {
  const d = logDir(dir);
  if (!existsSync(d)) return;
  const cutoff = Date.now() - keepDays * DAY_MS;
  for (const f of readdirSync(d)) {
    const m = f.match(/^checkin-(\d{4}-\d{2}-\d{2})\.log$/);
    if (!m) continue;
    const t = Date.parse(`${m[1]}T00:00:00+08:00`);
    if (Number.isFinite(t) && t < cutoff) {
      try { unlinkSync(join(d, f)); } catch { /* ignore */ }
    }
  }
}

// 非豆包平台签到分发。返回 {status, credit?, bizMessage?, sessionPatch?}。
async function platformCheckin(account, dir, opts = {}) {
  switch (account.platform) {
    case 'workbuddy': return workbuddyCheckin(account.session, opts);
    case 'trae': return traeCheckin(account.session, opts);
    case 'qoder': return qoderCheckin(account.session, opts);
    case 'jimeng': return jimengCheckin(account.session, opts);
    default: return browserPlatformCheckin(account.platform, account, dir);
  }
}

// 签到结果落账：状态机、records、日志（各平台共用）。
function finishResult(state, account, dir, result, attempts, day, now, timeSec) {
  const status = result.status;
  account.lastCheckin = {
    day, status, reserved: status === 'pending', attempts, at: now,
    ...(status === 'pending' ? { nextRetryAt: now + PENDING_RETRY_MS } : {}),
  };
  if (status === 'needs_login') {
    account.state = 'needs_login';
    account.failureAt = Date.now();
    account.upstreamCode = result.upstreamCode || 0;
  } else if (status === 'needs_verification') {
    account.state = 'needs_verification';
    account.failureAt = Date.now();
    account.upstreamCode = result.upstreamCode || 0;
  } else if (status === 'rate_limited') {
    account.state = 'rate_limited';
    account.failureAt = Date.now();
    account.upstreamCode = result.upstreamCode || 0;
    const delay = result.retryAfterMs && Number.isFinite(result.retryAfterMs)
      ? Math.min(Math.max(result.retryAfterMs, 0), DAY_MS)
      : 60000;
    account.retryAt = Date.now() + delay;
  } else if (status === 'unknown') {
    account.upstreamCode = result.upstreamCode || 0;
    // unknown 不暂停账号，下一轮可再试
  } else {
    account.state = 'ready';
    account.failureAt = 0;
    account.upstreamCode = result.upstreamCode || 0;
    account.retryAt = 0;
    account.reserved = false;
  }
  appendRecord(state, { platform: account.platform || 'doubao', alias: account.alias, day, status, at: Date.now() });
  saveState(state, dir);
  logLine(dir, {
    time: timeSec, platform: account.platform || 'doubao', alias: account.alias, status,
    upstream_code: result.upstreamCode || 0, ms: result.ms || 0,
    ...(result.credit !== undefined ? { credit: result.credit } : {}),
    ...(result.bizMessage ? { biz_message: result.bizMessage } : {}),
    ...(status === 'pending' ? { attempts, next_retry_at: account.lastCheckin.nextRetryAt } : {}),
  });
  return result;
}

// 跑一个账号一次签到（含 reserve 防重、状态更新、日志、records）
// pending 后限次重试（opts.force 手动跑立即重试）；
// 未到重试时间只回查，绝不每分钟刷接口。
export async function runOneAccount(state, account, dir, opts = {}) {
  const { day, timeSec } = beijingNow();
  const now = opts.now || Date.now();
  const sameDay = account.lastCheckin?.day === day;
  const alreadyReserved = sameDay && account.lastCheckin?.reserved === true;
  let attempts = sameDay ? (account.lastCheckin.attempts || (alreadyReserved ? 1 : 0)) : 0;
  if ((account.platform || 'doubao') !== 'doubao') {
    attempts += 1;
    account.lastCheckin = { day, status: 'submitting', reserved: true, attempts, at: now };
    saveState(state, dir);
    let result;
    try {
      result = await platformCheckin(account, dir, opts);
    } catch (e) {
      result = { status: 'unknown', upstreamCode: 0, ms: 0, bizMessage: e.message };
    }
    if (result.sessionPatch) Object.assign(account.session, result.sessionPatch);
    return finishResult(state, account, dir, result, attempts, day, now, timeSec);
  }
  const queryOnly = alreadyReserved && !opts.force && !pendingRetryDue(account.lastCheckin, now);
  let result;
  try {
    const reserve = () => {
      attempts += 1;
      account.lastCheckin = { day, status: 'submitting', reserved: true, attempts, at: now };
      saveState(state, dir);
    };
    if (opts.fetchImpl || opts.httpOnly) {
      // 测试 / 只查状态：旧 HTTP 链路（reward/claim 直调已证死，只在 mock 里用）
      result = await checkin(account.session, { fetchImpl: opts.fetchImpl, queryOnly, reserve });
    } else if (!state.browserCheckinEnabled && !opts.allowBrowserClick) {
      // 浏览器点击签到被关闭（set-browser-checkin false）：只查状态，绝不提交。
      result = await checkin(account.session, { queryOnly: true });
      if (result.status === 'pending') {
        result = { ...result, bizMessage: '浏览器活动页签到待启用确认，未提交领取' };
      }
    } else if (queryOnly) {
      result = await checkin(account.session, { queryOnly: true });
    } else {
      // 主路：官方活动页浏览器点击（页面 SDK 现场签名），一号一个持久 profile。
      result = await browserCheckin(account.session, {
        profileDir: join(dir, `checkin-profile-${account.id}`),
        probeOnly: Boolean(opts.probeOnly),
        reserve,
      });
      if (result.probe) attempts = sameDay ? (account.lastCheckin?.attempts || 0) : 0;
    }
  } catch (e) {
    result = { status: 'unknown', upstreamCode: 0, ms: 0 };
  }
  return finishResult(state, account, dir, result, attempts, day, now, timeSec);
}

function accountDue(account, state, now = Date.now()) {
  if (!account.enabled || !account.auto) return false;
  if (account.state === 'needs_login' || account.state === 'needs_verification') return false;
  if (account.state === 'rate_limited' && account.retryAt && now < account.retryAt) return false;
  const { day } = beijingNow();
  if (account.lastCheckin?.day === day
    && ['claimed', 'done'].includes(account.lastCheckin.status)) return false;
  return true;
}

// 一次全量（once / serve 到点时）：账号串行、间隔 5–10 秒
export async function runDue(state, dir, opts = {}) {
  const results = [];
  const due = state.accounts.filter((a) => accountDue(a, state));
  for (let i = 0; i < due.length; i++) {
    if (i > 0) await sleep(5000 + randomInt(0, 5000));
    const r = await runOneAccount(state, due[i], dir, opts);
    results.push({ alias: due[i].alias, platform: due[i].platform || 'doubao', ...r });
  }
  return results;
}

export function qrDir(dir) { return join(dir, 'qr'); }

function writeQrStatus(dir, uuid, status, extra = {}) {
  const d = qrDir(dir);
  mkdirSync(d, { recursive: true });
  const now = Date.now();
  const file = join(d, `login-${uuid}.json`);
  const prev = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  writeFileSync(file, JSON.stringify({
    ...prev, status, updatedAt: now, ...extra,
  }, null, 2));
}

function cleanupQr(dir, uuid) {
  const d = qrDir(dir);
  for (const f of [`login-${uuid}.png`, `login-${uuid}.json`, 'login.png']) {
    try { unlinkSync(join(d, f)); } catch { /* ignore */ }
  }
}

// 入库收尾（浏览器扫码 / 纯 HTTP 扫码共用）：身份核验 → 入库 → 立即跑一次签到验证。
// cookiesInput：浏览器路径是 dedupe 后的 Cookie 数组，纯 HTTP 路径是 {名:值} 对象。
export async function finalizeLogin(alias, dir, cookiesInput, opts = {}) {
  const cookieArray = Array.isArray(cookiesInput)
    ? cookiesInput
    : Object.entries(cookiesInput || {}).map(([name, value]) => ({
      name, value, domain: 'www.doubao.com', path: '/',
    }));
  const session = normalizeSession(cookieArray);
  // 设备参数与登录会话保持一致，不要入库时换一套新设备，
  // 免得签到时设备身份与登录会话对不上。
  const cookieMap = Object.fromEntries(cookieArray.map((c) => [c.name, c.value]));
  const deviceParams = generateDeviceParams();
  session.deviceId = session.deviceId || cookieMap.device_id || deviceParams.device_id;
  session.webId = session.webId || cookieMap.web_id || deviceParams.web_id;
  session.fingerprint = session.fingerprint || cookieMap.s_v_web_id || deviceParams.fp;
  if (opts.userAgent) session.userAgent = opts.userAgent;
  const idCheck = await verifyIdentity(session, opts.fetchImpl);
  if (!idCheck.ok) {
    console.log('身份核验未通过，本次扫码的会话未入库。请重新扫码，或走 JSON 导入备选路线。');
    return 1;
  }
  const state = loadState(dir);
  const existing = alias ? findAccount(state, alias) : null;
  const account = {
    id: existing ? existing.id : newAccountId(),
    platform: 'doubao',
    alias: alias || idCheck.name || `豆包账号-${state.accounts.length + 1}`,
    identity: idCheck.identity || '',
    enabled: true, auto: true, state: 'ready',
    session,
    lastCheckin: null, reserved: false, failureAt: 0, upstreamCode: 0, retryAt: 0,
  };
  if (existing) {
    Object.assign(existing, account); // 重新扫码：旧会话被新会话整体替换
  } else {
    addAccount(state, account);
  }
  saveState(state, dir);
  console.log('正在用新账号跑一次签到验证……');
  const target = findAccount(state, account.id);
  const r = await runOneAccount(state, target, dir, opts);
  if (r.status === 'claimed' || r.status === 'done') {
    console.log(`接入完成：${target.alias} 签到验证通过（${r.status}）。`);
    return 0;
  }
  if (r.status === 'needs_login') {
    console.log('签到验证返回登录失效，该账号已记 needs_login。扫码拿到的会话可能不被签到认可，请走 JSON 导入备选路线，不要反复重试。');
    return 1;
  }
  console.log(`签到验证结果：${r.status}（upstream=${r.upstreamCode}）。账号已入库，明天 ${effectiveTime(state)} 定时签到会再跑。`);
  return r.status === 'inactive' || r.status === 'ineligible' ? 0 : 1;
}

// login [alias] [--browser|--http|--probe]：扫码加账号，默认浏览器扫码。
// 纯 HTTP 扫码三次失败（确认后 2156 拒绝建会话）后默认改浏览器；
// --http 保留旧路，--probe 只生成二维码截图验证后立即停掉清理（不入库）。
// 同一时间只允许一个进行中的扫码登录（文件锁）。
export async function loginCommand(alias, dir, opts = {}) {
  const mode = opts.mode || 'browser';
  const d = qrDir(dir);
  mkdirSync(d, { recursive: true });
  const lockFile = join(d, '.login.lock');
  let lockFd;
  try {
    lockFd = openSync(lockFile, 'wx');
  } catch {
    console.log('已有正在进行的扫码登录，等它完成或过期后再试。');
    return 1;
  }
  const uuid = randomUUID();
  try {
    if (mode === 'browser') {
      console.log('正在用浏览器打开豆包登录页生成二维码……');
      const result = await browserLogin({
        profileDir: join(dir, `browser-profile-${uuid}`),
        probe: Boolean(opts.probe),
        onQr: async ({ qrBytes, qrFound }) => {
          const pngPath = join(d, `login-${uuid}.png`);
          writeFileSync(pngPath, qrBytes);
          // 固定文件名副本，方便在宿主机 data/qr/login.png 直接打开扫码
          writeFileSync(join(d, 'login.png'), qrBytes);
          writeQrStatus(dir, uuid, 'waiting_scan', {
            createdAt: Date.now(), expiresAt: Date.now() + 170000, png: pngPath, qrFound,
          });
          console.log(`二维码已生成：${pngPath}`);
          console.log('请用豆包 App 扫码，并在手机上点确认（约 170 秒内有效）。');
        },
        onStatus: (status) => {
          writeQrStatus(dir, uuid, status);
          if (status === 'scanned') console.log('已扫码，请在手机上确认。');
          if (status === 'confirmed') console.log('已确认，正在核验并入库……');
        },
      });
      if (opts.probe) {
        // 探针：截图留给调用方验清晰度后自行删除，浏览器已停、profile 已清。
        console.log(`探针完成：${JSON.stringify(result.probe)}`);
        return result.probe?.qrFound ? 0 : 1;
      }
      if (result.status !== 'confirmed') {
        writeQrStatus(dir, uuid, 'expired');
        console.log(`扫码未完成：${result.error || result.status}。请重新跑 login 生成新码。`);
        cleanupQr(dir, uuid);
        return 1;
      }
      const code = await finalizeLogin(alias, dir, result.cookies, { ...opts, userAgent: result.userAgent });
      cleanupQr(dir, uuid);
      return code;
    }
    // 纯 HTTP 旧路（--http）
    const fetchImpl = opts.fetchImpl;
    const sessionCookies = {};
    console.log('正在向豆包请求登录二维码……');
    const csrf = await getCsrfToken(sessionCookies, fetchImpl);
    const { token, qrBytes } = await getQrCode(csrf, sessionCookies, fetchImpl);
    const pngPath = join(d, `login-${uuid}.png`);
    writeFileSync(pngPath, qrBytes);
    writeFileSync(join(d, 'login.png'), qrBytes);
    writeQrStatus(dir, uuid, 'waiting_scan', {
      createdAt: Date.now(), expiresAt: Date.now() + 120000, png: pngPath,
    });
    console.log(`二维码已生成：${pngPath}`);
    console.log('请用豆包 App 扫码，并在手机上点确认（120 秒内有效）。');
    const result = await pollQrConnect(token, csrf, sessionCookies, fetchImpl, (status) => {
      writeQrStatus(dir, uuid, status);
      if (status === 'scanned') console.log('已扫码，请在手机上确认。');
      if (status === 'confirmed') console.log('已确认，正在核验并入库……');
    });
    if (result.status !== 'confirmed') {
      writeQrStatus(dir, uuid, 'expired');
      console.log(`扫码未完成：${result.error || result.status}。请重新跑 login 生成新码。`);
      cleanupQr(dir, uuid);
      return 1;
    }
    const code = await finalizeLogin(alias, dir, result.cookies, opts);
    cleanupQr(dir, uuid);
    return code;
  } catch (e) {
    console.log(`登录失败：${e.message}`);
    cleanupQr(dir, uuid);
    return 1;
  } finally {
    try { closeSync(lockFd); unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

// import <file>：备选路线。格式 {schema:"doubao-work-accounts/v1", version:3, accounts:[...]}，1–20 个。
// 逐个调身份接口核验，通过才入库；导入文件导入后立即删除。
export async function importCommand(file, dir, opts = {}) {
  const fetchImpl = opts.fetchImpl;
  if (!existsSync(file)) { console.log(`找不到导入文件：${file}`); return 1; }
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (raw.schema !== 'doubao-work-accounts/v1' || raw.version !== 3 || !Array.isArray(raw.accounts)) {
    console.log('导入文件格式不对，需要 {schema:"doubao-work-accounts/v1", version:3, accounts:[...]}。');
    return 1;
  }
  if (raw.accounts.length < 1 || raw.accounts.length > 20) {
    console.log('一次导入 1–20 个账号。');
    return 1;
  }
  const state = loadState(dir);
  let okCount = 0;
  for (const row of raw.accounts) {
    try {
      const session = normalizeSession(row.session);
      if (row.session?.deviceId) session.deviceId = row.session.deviceId;
      if (row.session?.webId) session.webId = row.session.webId;
      if (row.session?.fingerprint) session.fingerprint = row.session.fingerprint;
      const idCheck = await verifyIdentity(session, fetchImpl);
      if (!idCheck.ok) { console.log(`跳过 ${row.alias || row.id}：身份核验未通过。`); continue; }
      const existing = state.accounts.find((a) => a.id === row.id);
      if (existing) { console.log(`跳过 ${row.alias || row.id}：id 已存在。`); continue; }
      addAccount(state, {
        id: row.id || newAccountId(),
        platform: 'doubao',
        alias: row.alias || idCheck.name || '豆包账号',
        identity: idCheck.identity || '',
        enabled: row.enabled !== false, auto: row.auto !== false, state: 'ready',
        session, lastCheckin: null, reserved: false, failureAt: 0, upstreamCode: 0, retryAt: 0,
      });
      okCount++;
      console.log(`已导入：${row.alias || row.id}`);
    } catch (e) {
      console.log(`跳过 ${row.alias || row.id}：${e.message}`);
    }
  }
  saveState(state, dir);
  try { unlinkSync(file); console.log('导入文件已删除。'); } catch { /* ignore */ }
  console.log(`导入完成：${okCount}/${raw.accounts.length} 个账号入库。`);
  return 0;
}

// ---------- 多平台登录 ----------

export function getOrCreatePlatformAccount(state, platformId, alias) {
  const existing = alias
    ? state.accounts.find((a) => a.platform === platformId && a.alias === alias)
    : null;
  if (existing) return existing;
  const count = state.accounts.filter((a) => a.platform === platformId).length;
  const account = {
    id: newAccountId(),
    platform: platformId,
    alias: alias || `${platformName(platformId)}账号-${count + 1}`,
    identity: '',
    enabled: true, auto: true, state: 'ready',
    session: {},
    lastCheckin: null, reserved: false, failureAt: 0, upstreamCode: 0, retryAt: 0,
  };
  addAccount(state, account);
  return account;
}

// 平台账号入库收尾：保存会话 → 立即跑一次签到验证。
export async function finalizePlatformAccount(platformId, alias, dir, session, opts = {}) {
  const state = loadState(dir);
  const account = getOrCreatePlatformAccount(state, platformId, alias);
  if (session) account.session = session;
  account.state = 'ready';
  account.enabled = true;
  account.auto = true;
  saveState(state, dir);
  console.log(`正在用 ${platformName(platformId)} 账号「${account.alias}」跑一次签到验证……`);
  const r = await runOneAccount(state, account, dir, { force: true, ...opts });
  if (r.status === 'claimed' || r.status === 'done') {
    console.log(`接入完成：[${platformName(platformId)}] ${account.alias} 签到验证通过（${r.status}${r.credit ? `，+${r.credit}` : ''}）。`);
    return 0;
  }
  console.log(`签到验证结果：${r.status}${r.bizMessage ? `（${r.bizMessage}）` : ''}。账号已入库，定时签到会继续跑。`);
  return r.status === 'inactive' || r.status === 'ineligible' ? 0 : 1;
}

function readStdinLine(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}

// Trae CN 登录：授权页在容器浏览器打开并截图，用户扫码/手机号登录，
// 回调跳回容器内 127.0.0.1:17388 自动接收，不用粘贴。--paste 为旧路备选。
async function traeLoginCommand(alias, dir, opts = {}) {
  const identity = createTraeIdentity();
  const pkce = createPkce();
  const loginTraceId = randomBytes(16).toString('hex');
  const url = buildTraeAuthUrl(identity, { loginTraceId, codeChallenge: pkce.challenge });
  let callbackUrl = opts.callbackArg;
  if (!callbackUrl && opts.paste) {
    console.log('请在自己浏览器打开下面的链接并登录 Trae CN：');
    console.log(url);
    console.log('登录完成后浏览器会跳转到一个打不开的 127.0.0.1 地址（正常现象），把地址栏完整 URL 复制粘贴到这里回车：');
    callbackUrl = await readStdinLine('回调 URL：');
  }
  if (!callbackUrl) {
    // 容器内监听回环回调 + 浏览器截图扫码
    let captured = null;
    const server = createServer((req, res) => {
      if (req.url && req.url.startsWith('/authorize')) {
        captured = `http://127.0.0.1:17388${req.url}`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h2>登录成功，可以关闭此页面</h2>');
      } else {
        res.writeHead(404); res.end();
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(17388, '127.0.0.1', resolve);
    }).catch((e) => {
      throw new Error(`回调监听端口 17388 被占用（${e.message}），可改用 login trae --paste 粘贴回调`);
    });
    const uuid = randomUUID();
    const d = qrDir(dir);
    mkdirSync(d, { recursive: true });
    const onQr = async (pngBytes) => {
      writeFileSync(join(d, `login-${uuid}.png`), pngBytes);
      writeFileSync(join(d, 'login.png'), pngBytes);
      writeQrStatus(dir, uuid, 'waiting_scan', { createdAt: Date.now(), platform: 'trae' });
      console.log(`Trae 登录页截图已生成：${join(d, 'login.png')}，请打开图片扫码或按页面方式登录（5 分钟内有效，截图每 20 秒刷新）。`);
    };
    try {
      const { status, page } = await browserWaitLogin({
        profileDir: join(dir, 'profiles', `trae-login-${uuid}`),
        url,
        onQr,
        isLoggedIn: async () => Boolean(captured),
      });
      if (page) await page.close().catch(() => {});
      if (status !== 'confirmed' || !captured) {
        console.log('登录未完成（超时），请重新运行 login trae。');
        cleanupQr(dir, uuid);
        return 1;
      }
      callbackUrl = captured;
    } finally {
      server.close();
      cleanupQr(dir, uuid);
    }
  }
  const parsed = parseTraeCallback(callbackUrl);
  if (parsed.loginTraceId && parsed.loginTraceId !== loginTraceId) {
    console.log('回调与本次登录会话不匹配（loginTraceID 不一致），请重新运行 login trae。');
    return 1;
  }
  let tokens;
  if (parsed.authCode) {
    tokens = await exchangeTraeAuthCode(identity, {
      authCode: parsed.authCode, codeVerifier: pkce.verifier, host: parsed.host,
    });
  } else {
    tokens = { accessToken: parsed.accessToken || '', refreshToken: parsed.refreshToken };
  }
  const session = {
    ...identity,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    userId: parsed.userId || '',
    name: parsed.name || '',
    host: parsed.host,
  };
  return finalizePlatformAccount('trae', alias || parsed.name || undefined, dir, session);
}

// Qoder CN 登录：设备授权二维码，手机扫码登录确认，服务端轮询拿 token。
// --paste 为旧路备选（粘贴桌面端 token）。
async function qoderLoginCommand(alias, dir, opts = {}) {
  if (opts.paste) {
    console.log('请粘贴 Qoder 桌面端的 access token 后回车（token 会过期，失效后重新粘贴）：');
    const token = await readStdinLine('token：');
    if (!token) { console.log('token 为空，已取消。'); return 1; }
    const machineId = await readStdinLine('machine-id（可选，没有直接回车）：');
    return finalizePlatformAccount('qoder', alias, dir, { token, machineId: machineId || '' });
  }
  const auth = createQoderAuthorization();
  const d = qrDir(dir);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'login.png'), qrPng(auth.authUrl));
  writeQrStatus(dir, 'qoder', 'waiting_scan', { createdAt: Date.now(), platform: 'qoder' });
  console.log(`请用手机扫码登录 Qoder 并确认授权，二维码图片：${join(d, 'login.png')}`);
  console.log(`也可以在浏览器打开链接登录：${auth.authUrl}`);
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    const session = await pollQoderToken(auth).catch((e) => {
      console.log(`轮询出错：${e.message}，继续等待……`);
      return null;
    });
    if (session) {
      cleanupQr(dir, 'qoder');
      return finalizePlatformAccount('qoder', alias || session.name || undefined, dir, session);
    }
    await sleep(3000);
  }
  cleanupQr(dir, 'qoder');
  console.log('登录未完成（超时），请重新运行 login qoder。');
  return 1;
}

// WorkBuddy 登录：扫描 CodeBuddy CLI 一次性登录容器落下的明文凭据并自动导入。
// 没找到时打印一次性登录容器命令（glibc 镜像，登录后凭据落数据卷）。
async function workbuddyLoginCommand(alias, dir) {
  const candidates = [
    join(dir, 'codebuddy-home', '.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info'),
    join(dir, 'codebuddy-home', '.config/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info'),
  ];
  const found = candidates.find((f) => existsSync(f));
  if (!found) {
    console.log('还没找到 CodeBuddy CLI 登录凭据。先在 NAS 上跑一次性登录容器（只需一次）：');
    console.log('');
    console.log('docker run --rm -it \\');
    console.log(`  -v ${dir}:/data \\`);
    console.log('  -e HOME=/data/codebuddy-home \\');
    console.log('  -e CODEBUDDY_INTERNET_ENVIRONMENT=internal \\');
    console.log('  node:22-slim sh -c "npm i -g @tencent-ai/codebuddy-code --registry=https://registry.npmmirror.com && codebuddy"');
    console.log('');
    console.log('选 Chinese Site，把终端里的登录链接复制到浏览器微信扫码登录，登完 Ctrl+C 退出，');
    console.log('再跑一次 login workbuddy，凭据会自动导入并删除。');
    return 1;
  }
  let session;
  try {
    session = parseWorkbuddyCredential(readFileSync(found, 'utf8'));
  } catch (e) {
    console.log(`凭据解析失败：${e.message}`);
    return 1;
  }
  const code = await finalizePlatformAccount('workbuddy', alias, dir, session);
  try { rmSync(join(dir, 'codebuddy-home'), { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('CLI 登录凭据已导入并清理。');
  return code;
}

// WorkBuddy 导入：凭据 JSON 文件（导入后删除文件，避免明文 token 留盘）。
async function workbuddyImportCommand(file, alias, dir) {
  if (!file || !existsSync(file)) { console.log(`找不到凭据文件：${file || ''}`); return 1; }
  let session;
  try {
    session = parseWorkbuddyCredential(readFileSync(file, 'utf8'));
  } catch (e) {
    console.log(`凭据解析失败：${e.message}`);
    return 1;
  }
  const code = await finalizePlatformAccount('workbuddy', alias, dir, session);
  try { unlinkSync(file); console.log('导入文件已删除（凭据已加密入库）。'); } catch { /* ignore */ }
  return code;
}

// Qoder 导入：文件第一行 token，第二行可选 machine-id。
async function qoderImportCommand(file, alias, dir) {
  if (!file || !existsSync(file)) { console.log(`找不到 token 文件：${file || ''}`); return 1; }
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) { console.log('token 文件为空。'); return 1; }
  const code = await finalizePlatformAccount('qoder', alias, dir, {
    token: lines[0], machineId: lines[1] || '',
  });
  try { unlinkSync(file); console.log('导入文件已删除（token 已加密入库）。'); } catch { /* ignore */ }
  return code;
}

// 手机号+验证码接力：程序提示输入，自动填入登录页（平台无二维码时的自有登录方式）。
export async function phoneLoginPrepare(page, prompt = readStdinLine) {
  await page.clickByText(['手机号登录', '验证码登录', '^登录$']).catch(() => null);
  await sleep(2000);
  const phone = await prompt('请输入手机号：');
  if (!phone) throw new Error('手机号为空，已取消');
  const filledPhone = await page.fillInput(['手机号', '手机号码', 'tel', 'phone'], phone);
  if (!filledPhone) throw new Error('页面上没找到手机号输入框，请改用扫码登录');
  await page.clickByText(['获取验证码', '发送验证码', '获取短信验证码']);
  const code = await prompt('请输入短信验证码：');
  if (!code) throw new Error('验证码为空，已取消');
  const filledCode = await page.fillInput(['验证码', 'code'], code);
  if (!filledCode) throw new Error('页面上没找到验证码输入框');
  await page.clickByText(['^登录$', '立即登录', '登录/注册', '^确定$']);
  await sleep(3000);
}

// 浏览器扫码平台登录（智谱 / MiniMax / 扣子 / 扣子编程 / 即梦）。
// opts.phone=true 时改用手机号+验证码接力。
async function browserLoginPlatformCommand(platformId, alias, dir, opts = {}) {
  const state = loadState(dir);
  const account = getOrCreatePlatformAccount(state, platformId, alias);
  saveState(state, dir);
  const uuid = randomUUID();
  const d = qrDir(dir);
  mkdirSync(d, { recursive: true });
  const onQr = async (pngBytes) => {
    writeFileSync(join(d, `login-${uuid}.png`), pngBytes);
    writeFileSync(join(d, 'login.png'), pngBytes);
    writeQrStatus(dir, uuid, 'waiting_scan', { createdAt: Date.now(), platform: platformId });
    console.log(`登录页截图已生成：${join(d, 'login.png')}，请打开图片扫码/完成登录（5 分钟内有效，截图每 20 秒刷新）。`);
  };
  try {
    if (platformId === 'jimeng') {
      const { status, page } = await browserWaitLogin({
        profileDir: join(dir, 'profiles', `jimeng-${account.id}`),
        url: JIMENG_LOGIN_URL,
        onQr,
        prepare: opts.phone ? phoneLoginPrepare : undefined,
        isLoggedIn: async (p) => {
          const cookies = await p.getCookies().catch(() => []);
          return browserCookieValue(cookies, 'sessionid', 'jianying.com').length > 20;
        },
      });
      if (status !== 'confirmed' || !page) {
        console.log('登录未完成（超时），请重新运行 login jimeng。');
        cleanupQr(dir, uuid);
        return 1;
      }
      const cookies = await page.getCookies().catch(() => []);
      const session = {
        sessionid: browserCookieValue(cookies, 'sessionid', 'jianying.com'),
        uidTt: browserCookieValue(cookies, 'uid_tt', 'jianying.com'),
        webId: newJimengWebId(),
      };
      await page.close().catch(() => {});
      cleanupQr(dir, uuid);
      return finalizePlatformAccount('jimeng', account.alias, dir, session);
    }
    const status = await browserPlatformLogin(platformId, account, dir, onQr, opts.phone ? phoneLoginPrepare : undefined);
    cleanupQr(dir, uuid);
    if (status !== 'confirmed') {
      console.log(`登录未完成（超时），请重新运行 login ${platformId}。`);
      return 1;
    }
    return finalizePlatformAccount(platformId, account.alias, dir, null);
  } catch (e) {
    cleanupQr(dir, uuid);
    console.log(`登录失败：${e.message}`);
    return 1;
  }
}

export function statusCommand(dir) {
  const state = loadState(dir);
  const mail = mailConfig();
  console.log(`签到时间：${effectiveTime(state)}（北京时间）  开关：${state.enabled ? '开' : '关'}  浏览器签到：${state.browserCheckinEnabled ? '已启用' : '已关闭'}  邮件提醒：${mail ? mail.notify : '未配置'}  账号：${state.accounts.length} 个`);
  if (!state.accounts.length) { console.log('暂无账号。跑 node src/run.mjs login <平台> <别名> 加账号，平台见 login --help 说明（默认豆包）。'); return 0; }
  for (const a of state.accounts) {
    const last = a.lastCheckin
      ? `${a.lastCheckin.day} ${a.lastCheckin.status}` : '未跑过';
    const extra = a.lastCheckin?.status === 'pending'
      ? `  attempts=${a.lastCheckin.attempts || 0} next_retry=${a.lastCheckin.nextRetryAt ? new Date(a.lastCheckin.nextRetryAt).toISOString() : '-'}` : '';
    console.log(`- [${platformName(a.platform)}] ${a.alias}  state=${a.state}  last=${last}${extra}`);
  }
  return 0;
}

// retest <id>：去官网完成验证后，先调身份接口核验，通过才恢复 ready
export async function retestCommand(idOrAlias, dir, opts = {}) {
  const state = loadState(dir);
  const account = findAccount(state, idOrAlias);
  if (!account) { console.log(`找不到账号 ${idOrAlias}`); return 1; }
  const idCheck = await verifyIdentity(account.session, opts.fetchImpl);
  if (!idCheck.ok) { console.log('身份核验未通过，账号仍暂停。'); return 1; }
  account.state = 'ready';
  account.failureAt = 0;
  account.upstreamCode = 0;
  account.retryAt = 0;
  saveState(state, dir);
  console.log(`${account.alias} 已恢复 ready。`);
  return 0;
}

// serve：常驻，每 60 秒检查一次北京时间，到点依次签到
export async function serve(dir, opts = {}) {
  pruneLogs(dir);
  if (process.env.WEB_PORT) {
    const { startWeb } = await import('./web.mjs');
    await startWeb(dir);
  }
  console.log(`ai-checkin 已启动，每天 ${effectiveTime(loadState(dir))}（北京时间）自动签到。Ctrl+C 退出。`);
  const busy = new Set();
  const tick = async () => {
    const state = loadState(dir);
    if (!state.enabled) return;
    const { day, time } = beijingNow();
    if (time < effectiveTime(state)) return;
    const results = [];
    for (const account of state.accounts) {
      if (busy.has(account.id)) continue;
      const minTime = PLATFORMS[account.platform]?.minTime;
      if (minTime && time < minTime) continue;
      if (!accountDue(account, state)) continue;
      if (account.lastCheckin?.day === day && account.lastCheckin.status === 'pending') {
        // pending：未到重试时间直接跳过，不每分钟回查刷接口；
        // 到点后 runOneAccount 会限次重试 claim（服务端说「请稍后重试」）。
        if (!pendingRetryDue(account.lastCheckin)) continue;
        busy.add(account.id);
        try {
          const r = await runOneAccount(state, account, dir, opts);
          results.push({ alias: account.alias, platform: account.platform || 'doubao', ...r });
        } finally { busy.delete(account.id); }
        continue;
      }
      if (account.lastCheckin?.day === day) continue;
      busy.add(account.id);
      try {
        const r = await runOneAccount(state, account, dir, opts);
        results.push({ alias: account.alias, platform: account.platform || 'doubao', ...r });
      } finally { busy.delete(account.id); }
      await sleep(5000 + randomInt(0, 5000));
    }
    if (results.length) await notifyCheckin(results, beijingNow());
  };
  await tick();
  const timer = setInterval(() => { tick().catch((e) => console.log(`tick 出错：${e.message}`)); }, 60000);
  const stop = () => { clearInterval(timer); console.log('ai-checkin 已停止。'); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await new Promise(() => {}); // 常驻不退出
}

async function main() {
  const dir = stateDir();
  const [cmd, arg, arg2] = process.argv.slice(2);
  switch (cmd) {
    case 'serve': await serve(dir); break;
    case 'web': {
      // 网页端 + 定时签到一起跑（Linux/Windows 本地部署用）
      if (!process.env.WEB_PORT) process.env.WEB_PORT = '18090';
      await serve(dir);
      break;
    }
    case 'once': {
      // 手动跑 = 立即真提交（pending 时不等 30 分钟），不再只回查糊弄
      const state = loadState(dir);
      if (arg) {
        const account = findAccount(state, arg);
        if (!account) { console.log(`找不到账号 ${arg}`); process.exit(1); }
        const r = await runOneAccount(state, account, dir, { force: true });
        await notifyCheckin([{ alias: account.alias, platform: account.platform || 'doubao', ...r }], beijingNow());
      } else {
        const results = await runDue(state, dir, { force: true });
        if (!results.length) console.log('今天没有需要签到的账号。');
        else await notifyCheckin(results, beijingNow());
      }
      break;
    }
    case 'test-mail': process.exit(await sendTestMail()); break;
    case 'login':
    case 'login-browser':
    case 'login-http': {
      const rest = process.argv.slice(3);
      const positional = rest.filter((a) => !a.startsWith('--'));
      const first = positional[0];
      if (isPlatformId(first) && first !== 'doubao') {
        const alias = positional[1];
        if (first === 'trae') {
          const cbIdx = rest.indexOf('--callback');
          process.exit(await traeLoginCommand(alias, dir, {
            callbackArg: cbIdx >= 0 ? rest[cbIdx + 1] : undefined,
            paste: rest.includes('--paste'),
          }));
        } else if (first === 'qoder') {
          process.exit(await qoderLoginCommand(alias, dir, { paste: rest.includes('--paste') }));
        } else if (first === 'workbuddy') {
          process.exit(await workbuddyLoginCommand(alias, dir));
        } else {
          process.exit(await browserLoginPlatformCommand(first, alias, dir, { phone: rest.includes('--phone') }));
        }
        break;
      }
      const alias = first === 'doubao' ? positional[1] : first;
      const mode = cmd === 'login-http' || rest.includes('--http') ? 'http' : 'browser';
      process.exit(await loginCommand(alias, dir, { mode, probe: rest.includes('--probe') }));
      break;
    }
    case 'import': {
      if (arg === 'workbuddy') process.exit(await workbuddyImportCommand(arg2, process.argv[5], dir));
      else if (arg === 'qoder') process.exit(await qoderImportCommand(arg2, process.argv[5], dir));
      else process.exit(await importCommand(arg, dir));
      break;
    }
    case 'remove': {
      const state = loadState(dir);
      if (!findAccount(state, arg)) { console.log(`找不到账号 ${arg}`); process.exit(1); }
      const removed = removeAccount(state, arg);
      saveState(state, dir);
      console.log(`已删除：${removed.alias}`);
      break;
    }
    case 'status': process.exit(statusCommand(dir)); break;
    case 'set-time': {
      if (!validTime(arg)) { console.log('时间格式不对，用 HH:MM，例如 09:30。'); process.exit(1); }
      const state = loadState(dir);
      state.time = arg;
      saveState(state, dir);
      console.log(`签到时间已改为 ${arg}（北京时间）。`);
      break;
    }
    case 'set-enabled': {
      const state = loadState(dir);
      state.enabled = arg === 'true';
      saveState(state, dir);
      console.log(`总开关：${state.enabled ? '开' : '关'}。`);
      break;
    }
    case 'retest': process.exit(await retestCommand(arg, dir)); break;
    case 'probe-checkin': {
      // 只打开活动页确认签到卡/按钮，绝不点击提交
      const state = loadState(dir);
      const account = arg ? findAccount(state, arg) : state.accounts[0];
      if (!account) { console.log('没有账号。'); process.exit(1); }
      const r = await browserCheckin(account.session, {
        profileDir: join(dir, `checkin-profile-${account.id}`), probeOnly: true,
      });
      console.log(`probe-checkin ${account.alias} ${r.status} upstream=${r.upstreamCode} ${r.bizMessage || ''}`);
      process.exit(r.probe || r.status === 'done' ? 0 : 1);
    }
    case 'set-browser-checkin': {
      const state = loadState(dir);
      state.browserCheckinEnabled = arg === 'true';
      saveState(state, dir);
      console.log(`浏览器活动页签到：${state.browserCheckinEnabled ? '已启用（once/serve 将真实点击）' : '已关闭（只查状态）'}`);
      break;
    }
    default:
      console.log([
        '用法：node src/run.mjs <命令>',
        '  serve              常驻，每天到点（默认 09:30 北京时间，CHECKIN_TIME 或 set-time 可改）自动签到',
        '  web                网页端 + 定时签到（默认 http://127.0.0.1:18090，WEB_PORT/WEB_HOST/WEB_PASSWORD 可配）',
        '  once [别名或id]    立即跑一次（全部或单个账号）',
        '  login [别名]       豆包扫码加账号（容器内 Chromium 打开登录页截图二维码，豆包 App 扫码）',
        '  login <平台> [别名]  其他平台加账号：zhipu/minimax/jimeng/coze/coze-code/trae 扫码，qoder 二维码授权，workbuddy CLI 登录导入',
        '  login <平台> --phone  浏览器平台改用手机号+验证码登录（程序提示输入并自动填入页面）',
        '  import workbuddy <文件> [别名]  导入 WorkBuddy 明文凭据 JSON（导入后文件删除）',
        '  import qoder <文件> [别名]  导入 Qoder token 文件（第一行 token，第二行可选 machine-id）',
        '  login --http [别名]  纯 HTTP 扫码旧路（三次失败 2156，仅备选）',
        '  login --probe      只生成二维码截图验证后停掉清理，不入库',
        '  import <文件>      备选：导入原项目格式的账号 JSON（导入后文件立即删除）',
        '  remove <别名或id>  删除账号',
        '  status             查看每账号 state / 上次签到（不输出任何凭证）',
        '  set-time HH:MM     改签到时间（CHECKIN_TIME 环境变量优先于此设置）',
        '  set-enabled true|false  总开关',
        '  retest <别名或id>  去官网验证后，核验并恢复账号',
        '  probe-checkin [别名] 只打开活动页探针，不点击提交',
        '  set-browser-checkin true|false  启用/关闭浏览器活动页点击签到（默认启用）',
        '  test-mail          发送一封测试邮件，验证 SMTP 配置',
      ].join('\n'));
      process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
