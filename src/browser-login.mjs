import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// 浏览器扫码登录：容器内 Chromium（优先 Xvfb 虚拟显示的 headed 模式，
// 没有 Xvfb 时退回 --headless=new）打开豆包真实登录页，截二维码图供扫码，
// 登录成功后从浏览器收齐 Cookie。直接走 CDP pipe 协议，零 npm 依赖。
// 背景：纯 HTTP 扫码三次失败，第三次确认后服务端回 2156 拒绝建会话，
// 疑似纯 HTTP 会话太薄触发风控；真实浏览器有完整 JS、Cookie 与指纹。
// /chat/login 实测是“未找到页面”，真实入口是 /chat/ 页右上角“登录”按钮弹出的登录框。
export const LOGIN_URL = process.env.DOUBAO_LOGIN_URL || 'https://www.doubao.com/chat/';
export const BROWSER_QR_TIMEOUT_MS = 170000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findExecutable(candidates) {
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return '';
}

export function chromiumPath() {
  const localAppData = process.env.LOCALAPPDATA || '';
  return findExecutable([
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    // Windows：系统 Chrome / Edge（网页端部署免装 Chromium）
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    localAppData ? `${localAppData}\\Google\\Chrome\\Application\\chrome.exe` : '',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ]);
}

// 从页面候选元素里挑最像二维码的一个：近正方形、尺寸适中、
// class/id/alt/父级文案带 qr/code/扫码 线索的加分。
export function chooseQrCandidate(candidates) {
  let best = null;
  let bestScore = -Infinity;
  for (const c of candidates || []) {
    const w = Number(c.width) || 0;
    const h = Number(c.height) || 0;
    if (w < 100 || h < 100 || w > 600 || h > 600) continue;
    const ratio = w / h;
    if (ratio < 0.75 || ratio > 1.33) continue;
    let score = 0;
    score -= Math.abs(1 - ratio) * 100;
    score -= Math.abs(w - 220) / 10;
    const hint = `${c.className || ''} ${c.id || ''} ${c.alt || ''} ${c.parentText || ''}`.toLowerCase();
    if (/qr|qrcode|code/.test(hint)) score += 40;
    if (/扫码|扫描|二维码/.test(hint)) score += 40;
    if (c.tag === 'canvas' || c.tag === 'svg') score += 10;
    if (c.srcKind === 'data' || c.srcKind === 'blob') score += 10;
    if (score > bestScore) { bestScore = score; best = { ...c, score }; }
  }
  return best;
}

// 浏览器 Cookie 去重：只留 doubao 域，同名优先 www、path=/、过期时间晚的。
// 返回可直接喂 normalizeSession 的数组（domain 统一成 www.doubao.com、path=/）。
export function dedupeDoubaoCookies(cookies) {
  const byName = new Map();
  const rank = (c) => {
    let r = 0;
    if (c.domain === 'www.doubao.com') r += 4;
    else if (c.domain === '.doubao.com') r += 3;
    else if (c.domain === 'doubao.com') r += 2;
    if ((c.path || '/') === '/') r += 2;
    if (c.expires && c.expires > 0) r += 1;
    return r;
  };
  for (const c of cookies || []) {
    const domain = String(c.domain || '').toLowerCase();
    if (!domain.endsWith('doubao.com')) continue;
    if (!c.name || c.value === undefined || c.value === null) continue;
    if (c.expires && c.expires > 0 && c.expires * 1000 < Date.now()) continue;
    const prev = byName.get(c.name);
    if (!prev || rank(c) > rank(prev)) byName.set(c.name, c);
  }
  return [...byName.values()].map((c) => ({
    name: c.name, value: String(c.value), domain: 'www.doubao.com', path: '/',
  }));
}

export class CdpPipe {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.buffer = Buffer.alloc(0);
    this.writeStream = proc.stdio[3];
    this.readStream = proc.stdio[4];
    this.readStream.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let idx;
      while ((idx = this.buffer.indexOf(0)) >= 0) {
        const raw = this.buffer.subarray(0, idx).toString('utf8');
        this.buffer = this.buffer.subarray(idx + 1);
        if (!raw) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.method && this.eventHandlers.has(msg.method)) {
          for (const fn of this.eventHandlers.get(msg.method)) {
            try { fn(msg.params || {}, msg.sessionId); } catch { /* ignore */ }
          }
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`CDP ${msg.error.message || JSON.stringify(msg.error)}`));
          else resolve(msg.result || {});
        }
      }
    });
    const failAll = (err) => {
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
    };
    proc.on('exit', (code) => failAll(new Error(`Chromium 已退出（code=${code}）`)));
    this.readStream.on('error', failAll);
    this.writeStream.on('error', () => {});
  }

  onEvent(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(fn);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.writeStream.write(payload + '\0');
    });
  }
}

export async function startXvfb() {
  const xvfb = findExecutable(['/usr/bin/Xvfb', '/usr/local/bin/Xvfb']);
  if (!xvfb || process.env.DISPLAY) return null;
  // 找一个空闲 display 号
  for (let n = 99; n < 110; n++) {
    if (existsSync(`/tmp/.X11-unix/X${n}`) || existsSync(`/tmp/.X${n}-lock`)) continue;
    const proc = spawn(xvfb, [`:${n}`, '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let exited = false;
    proc.on('exit', () => { exited = true; });
    for (let i = 0; i < 50 && !exited; i++) {
      if (existsSync(`/tmp/.X11-unix/X${n}`)) return { proc, display: `:${n}` };
      await sleep(100);
    }
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
  return null;
}

const PROBE_EXPR = `(() => {
  const visible = (el, r) => {
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0;
  };
  const candidates = [];
  for (const el of document.querySelectorAll('img, canvas, svg')) {
    const r = el.getBoundingClientRect();
    if (!visible(el, r)) continue;
    const src = el.currentSrc || el.src || '';
    candidates.push({
      tag: el.tagName.toLowerCase(),
      x: r.x, y: r.y, width: r.width, height: r.height,
      className: String(el.className?.baseVal ?? el.className ?? '').slice(0, 120),
      id: String(el.id || '').slice(0, 80),
      alt: String(el.alt || '').slice(0, 80),
      srcKind: src.startsWith('data:') ? 'data' : src.startsWith('blob:') ? 'blob' : src ? 'url' : '',
      srcLen: src.length,
      parentText: String(el.parentElement?.innerText || '').replace(/\\s+/g, ' ').slice(0, 120),
    });
  }
  const text = String(document.body?.innerText || '').replace(/\\s+/g, ' ');
  const buttons = [];
  for (const el of document.querySelectorAll('button, a, [role="button"]')) {
    const r = el.getBoundingClientRect();
    if (!visible(el, r)) continue;
    buttons.push({
      tag: el.tagName.toLowerCase(),
      text: String(el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').slice(0, 60),
      className: String(el.className?.baseVal ?? el.className ?? '').slice(0, 120),
      x: Math.round(r.x), y: Math.round(r.y),
      width: Math.round(r.width), height: Math.round(r.height),
    });
    if (buttons.length >= 40) break;
  }
  const clickTargets = { login: [], qrToggle: [] };
  for (const el of document.querySelectorAll('button, a, div, span, [role="button"]')) {
    const r = el.getBoundingClientRect();
    if (!visible(el, r) || r.width > 260 || r.height > 120) continue;
    const t = String(el.innerText || '').trim();
    const hint = String(el.className?.baseVal ?? el.className ?? '') + ' ' + String(el.getAttribute?.('title') || '') + ' ' + String(el.getAttribute?.('aria-label') || '');
    const item = { text: t.slice(0, 40), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), width: Math.round(r.width), height: Math.round(r.height) };
    if ((t === '登录' || t === '立即登录' || t === '登录/注册') && clickTargets.login.length < 10) clickTargets.login.push(item);
    if (/qr|scan|扫码/i.test(hint) && r.width >= 20 && r.width <= 100 && clickTargets.qrToggle.length < 10) clickTargets.qrToggle.push(item);
  }
  return {
    href: location.href,
    title: document.title,
    readyState: document.readyState,
    hasScanText: /扫码|扫描二维码|二维码登录/.test(text),
    scannedText: /扫描成功|已扫码|请在手机上确认|确认登录/.test(text),
    captchaText: /验证码|安全验证|人机验证|滑块/.test(text),
    textLen: text.length,
    textSnippet: text.slice(0, 400),
    buttons,
    clickTargets,
    candidates: candidates.slice(0, 40),
  };
})()`;

function logBrowser(stage, extra = {}) {
  console.log(`[browser-login] ${JSON.stringify({ stage, ...extra })}`);
}

// browserLogin({ onQr, onStatus, timeoutMs, probe, profileDir })
// onQr({ qrBytes, qrFound, probe })：二维码截图就绪/刷新时回调（落盘由调用方做）
// onStatus(status)：waiting_scan / scanned / confirmed
// 返回 { status:'confirmed'|'expired'|'error'|'probe', cookies, userAgent, probe, error }
export async function browserLogin(opts = {}) {
  const exe = chromiumPath();
  if (!exe) throw new Error('容器里找不到 Chromium（CHROMIUM_PATH 未设置且 /usr/bin/chromium 不存在）');
  const timeoutMs = opts.timeoutMs || BROWSER_QR_TIMEOUT_MS;
  const profileDir = opts.profileDir || join(tmpdir(), `doubao-browser-${randomUUID()}`);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  const xvfb = await startXvfb();
  const headed = Boolean(xvfb || process.env.DISPLAY);
  const args = [
    ...(headed ? [] : ['--headless=new']),
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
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
  let stderrTail = '';
  proc.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-2000); });
  proc.stdout.on('data', () => {});

  const cdp = new CdpPipe(proc);
  let sessionId;
  const send = (method, params, timeout) => cdp.send(method, params, sessionId, timeout);

  const cleanup = async () => {
    try { await cdp.send('Browser.close', {}, undefined, 3000); } catch { /* ignore */ }
    await sleep(300);
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    if (xvfb) { try { xvfb.proc.kill('SIGKILL'); } catch { /* ignore */ } }
    if (!opts.keepProfile) {
      try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };

  try {
    const version = await cdp.send('Browser.getVersion');
    const product = String(version.product || 'Chrome/0.0.0.0');
    const ver = (product.match(/\/([\d.]+)/) || [])[1] || '0.0.0.0';
    const userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
    logBrowser('launched', { product, headed, xvfb: Boolean(xvfb) });

    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = (targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('Chromium 没有 page target');
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true }));

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await send('Emulation.setUserAgentOverride', {
      userAgent, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Linux x86_64',
    });
    const nav = await send('Page.navigate', { url: LOGIN_URL });
    logBrowser('navigated', { url: LOGIN_URL, errorText: nav.errorText || '' });

    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error(`页面脚本执行失败：${String(d.exception?.description || d.text || '').slice(0, 300)}`);
      }
      return r.result?.value;
    };
    const getCookies = async () => {
      try {
        const r = await send('Network.getAllCookies');
        return r.cookies || [];
      } catch {
        const r = await send('Storage.getCookies');
        return r.cookies || [];
      }
    };
    const screenshot = async (clip) => {
      const params = { format: 'png', captureBeyondViewport: false };
      if (clip) params.clip = { ...clip, scale: 2 };
      const r = await send('Page.captureScreenshot', params, 30000);
      return Buffer.from(r.data, 'base64');
    };

    // 等二维码出现（最多 60 秒）：/chat/ 页先点“登录”，登录框若是手机号
    // 模式再点扫码切换图标；导航失败（SSL reset 等）重试一次。
    const clickAt = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    const start = Date.now();
    let probe = null;
    let candidate = null;
    let clickedLogin = false;
    let loginClicks = 0;
    let lastLoginClickAt = 0;
    let clickedQrToggle = false;
    let retriedNav = false;
    let lastLogAt = 0;
    let probeErrLogged = false;
    while (Date.now() - start < 60000) {
      probe = await evaluate(PROBE_EXPR).catch((e) => {
        if (!probeErrLogged) {
          probeErrLogged = true;
          logBrowser('probe-eval-error', { error: String(e.message || e).slice(0, 300) });
        }
        return null;
      });
      if (probe) {
        candidate = chooseQrCandidate(probe.candidates);
        if (candidate && probe.hasScanText) break;
        if (Date.now() - lastLogAt > 10000) {
          lastLogAt = Date.now();
          logBrowser('page-probe', {
            href: (() => { try { const u = new URL(probe.href); return `${u.host}${u.pathname}`; } catch { return String(probe.href || '').slice(0, 60); } })(),
            readyState: probe.readyState, hasScanText: probe.hasScanText,
            candidateCount: (probe.candidates || []).length,
            loginTargets: (probe.clickTargets?.login || []).length,
            qrToggles: (probe.clickTargets?.qrToggle || []).length,
            clickedLogin, clickedQrToggle,
          });
        }
        const loginTarget = probe.clickTargets?.login?.[0];
        // 登录框没弹出来（无扫码文案）时允许重点，最多 3 次、间隔 12 秒。
        // 2026-12-12 号2 实测：点一次后页面停在活动礼盒图、无扫码文案，
        // 旧逻辑 20 秒后误把礼盒图当二维码截图。
        if (!probe.hasScanText && loginTarget && probe.readyState === 'complete'
          && loginClicks < 3 && Date.now() - lastLoginClickAt > 12000) {
          clickedLogin = true;
          loginClicks += 1;
          lastLoginClickAt = Date.now();
          logBrowser('click-login', { x: loginTarget.x, y: loginTarget.y, text: loginTarget.text, attempt: loginClicks });
          await clickAt(loginTarget.x, loginTarget.y).catch(() => {});
          await sleep(3000);
          continue;
        }
        const toggle = probe.clickTargets?.qrToggle?.[0];
        if (clickedLogin && !clickedQrToggle && !probe.hasScanText && toggle
          && Date.now() - start > 8000) {
          clickedQrToggle = true;
          logBrowser('click-qr-toggle', { x: toggle.x, y: toggle.y });
          await clickAt(toggle.x, toggle.y).catch(() => {});
          await sleep(3000);
          continue;
        }
        // 没有扫码文案绝不把候选图当二维码；等满 60 秒仍没有就走整页截图/报错，
        // 不能把活动图发给用户扫。
        if (probe.readyState === 'complete' && probe.hasScanText && Date.now() - start > 25000) break;
      } else if (!retriedNav && Date.now() - start > 10000) {
        retriedNav = true;
        logBrowser('renavigate', { url: LOGIN_URL });
        await send('Page.navigate', { url: LOGIN_URL }).catch(() => {});
        await sleep(3000);
        continue;
      }
      await sleep(1000);
    }
    if (!probe) throw new Error(`登录页打开失败${stderrTail ? `：${stderrTail.split('\n').filter(Boolean).pop()}` : ''}`);
    if (!probe.hasScanText) candidate = null;

    const shotQr = async (cand) => {
      if (!cand) return screenshot(null);
      const pad = 24;
      const x = Math.max(0, cand.x - pad);
      const y = Math.max(0, cand.y - pad);
      return screenshot({
        x, y,
        width: Math.min(1280 - x, cand.width + pad * 2),
        height: Math.min(900 - y, cand.height + pad * 2),
      });
    };

    let qrBytes = await shotQr(candidate);
    const cookies0 = await getCookies().catch(() => []);
    const probeInfo = {
      href: (() => { try { const u = new URL(probe.href); return `${u.host}${u.pathname}`; } catch { return ''; } })(),
      title: probe.title,
      readyState: probe.readyState,
      hasScanText: probe.hasScanText,
      captchaText: probe.captchaText,
      candidateCount: (probe.candidates || []).length,
      qrFound: Boolean(candidate),
      qrBox: candidate ? {
        x: Math.round(candidate.x), y: Math.round(candidate.y),
        width: Math.round(candidate.width), height: Math.round(candidate.height),
        tag: candidate.tag,
      } : null,
      cookieNames: [...new Set(cookies0.map((c) => c.name))].sort(),
      pngBytes: qrBytes.length,
      headed,
      product,
    };
    if (opts.probe) {
      probeInfo.candidates = probe.candidates;
      probeInfo.buttons = probe.buttons;
      probeInfo.textSnippet = probe.textSnippet;
      qrBytes = await screenshot(null);
      probeInfo.pngBytes = qrBytes.length;
      probeInfo.fullPage = true;
    }
    logBrowser('qr-ready', opts.probe ? { ...probeInfo, candidates: undefined, buttons: undefined, textSnippet: undefined } : probeInfo);
    if (opts.onQr) await opts.onQr({ qrBytes, qrFound: Boolean(candidate), probe: probeInfo });
    if (opts.onStatus) opts.onStatus('waiting_scan');

    if (opts.probe) {
      return { status: 'probe', cookies: [], userAgent, probe: probeInfo, qrBytes, error: '' };
    }
    if (!candidate) {
      return { status: 'error', cookies: [], userAgent, probe: probeInfo, error: '登录页打开了但没找到二维码元素' };
    }

    // 轮询登录状态：sessionid 出现且页面离开 /login 即确认成功
    let scannedReported = false;
    let lastQrSignature = `${candidate.srcKind}:${candidate.srcLen}:${Math.round(candidate.width)}x${Math.round(candidate.height)}`;
    while (Date.now() - start < timeoutMs) {
      await sleep(2000);
      const [p, cookies] = await Promise.all([
        evaluate(PROBE_EXPR).catch(() => null),
        getCookies().catch(() => []),
      ]);
      const deduped = dedupeDoubaoCookies(cookies);
      const names = new Set(deduped.map((c) => c.name));
      const href = p?.href || '';
      const onLoginPage = /\/chat\/login|\/login/.test(href);
      if (p?.scannedText && !scannedReported) {
        scannedReported = true;
        logBrowser('scanned', { href: (() => { try { const u = new URL(href); return `${u.host}${u.pathname}`; } catch { return ''; } })() });
        if (opts.onStatus) opts.onStatus('scanned');
      }
      if ((names.has('sessionid') || names.has('sessionid_ss')) && !onLoginPage) {
        await sleep(2000); // 等跳转后 Cookie 种齐
        const finalCookies = dedupeDoubaoCookies(await getCookies().catch(() => cookies));
        logBrowser('confirmed', {
          cookieNames: finalCookies.map((c) => c.name).sort(),
          href: (() => { try { const u = new URL(href); return `${u.host}${u.pathname}`; } catch { return ''; } })(),
        });
        if (opts.onStatus) opts.onStatus('confirmed');
        return { status: 'confirmed', cookies: finalCookies, userAgent, probe: probeInfo, error: '' };
      }
      // 二维码被页面刷新时更新截图文件（状态文件 updatedAt 随之更新）
      if (p && onLoginPage) {
        const cand = chooseQrCandidate(p.candidates);
        if (cand) {
          const sig = `${cand.srcKind}:${cand.srcLen}:${Math.round(cand.width)}x${Math.round(cand.height)}`;
          if (sig !== lastQrSignature && cand.srcLen > 0) {
            lastQrSignature = sig;
            qrBytes = await shotQr(cand).catch(() => qrBytes);
            logBrowser('qr-refreshed', { pngBytes: qrBytes.length });
            if (opts.onQr) await opts.onQr({ qrBytes, qrFound: true, probe: probeInfo });
          }
        }
      }
    }
    return { status: 'expired', cookies: [], userAgent, probe: probeInfo, error: '二维码已过期（超时）' };
  } finally {
    await cleanup();
  }
}
