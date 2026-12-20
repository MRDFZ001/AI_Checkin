// 通用浏览器会话：基于 browser-login.mjs 的 CdpPipe，供各平台扫码登录与
// 浏览器型签到（智谱 / MiniMax / 扣子）共用。持久化 profile 一号一个，
// 登录态保存在 profile 目录里，日常运行打开页面即可。
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { CdpPipe, chromiumPath, startXvfb, sleep } from '../browser-login.mjs';

export { sleep };

// 打开一个页面会话。keepProfile=true 时 close 后保留 profile 目录（登录态）。
export async function launchPage({ profileDir, keepProfile = true } = {}) {
  const exe = chromiumPath();
  if (!exe) throw new Error('找不到 Chromium（CHROMIUM_PATH 未设置且 /usr/bin/chromium 不存在）');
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
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', () => {});
  const cdp = new CdpPipe(proc);
  let sessionId;
  const send = (method, params, timeout) => cdp.send(method, params, sessionId, timeout);

  const version = await cdp.send('Browser.getVersion');
  const product = String(version.product || 'Chrome/0.0.0.0');
  const ver = (product.match(/\/([\d.]+)/) || [])[1] || '0.0.0.0';
  const userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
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

  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面脚本执行失败：${String(d.exception?.description || d.text || '').slice(0, 300)}`);
    }
    return r.result?.value;
  };

  const page = {
    userAgent,
    navigate: (url) => send('Page.navigate', { url }),
    evaluate,
    async pageText() {
      return evaluate(`String(document.body?.innerText || '')`).catch(() => '');
    },
    async href() {
      return evaluate('location.href').catch(() => '');
    },
    async getCookies() {
      try {
        const r = await send('Network.getAllCookies');
        return r.cookies || [];
      } catch {
        const r = await send('Storage.getCookies');
        return r.cookies || [];
      }
    },
    async screenshot() {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 30000);
      return Buffer.from(r.data, 'base64');
    },
    async clickAt(x, y) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
    // 按文案找可见可点击元素并真实点击，返回点中的文案；找不到返回 null。
    async clickByText(patterns) {
      const target = await evaluate(`(() => {
        const pats = ${JSON.stringify(patterns)}.map((p) => new RegExp(p));
        const visible = (el, r) => {
          const s = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== 'none'
            && s.visibility !== 'hidden' && Number(s.opacity) > 0;
        };
        let best = null;
        for (const el of document.querySelectorAll('button, a, [role="button"], div, span')) {
          const r = el.getBoundingClientRect();
          if (!visible(el, r) || r.width > 480 || r.height > 160) continue;
          const t = String(el.innerText || '').trim();
          if (!t || t.length > 40) continue;
          const idx = pats.findIndex((p) => p.test(t));
          if (idx === -1) continue;
          const area = r.width * r.height;
          if (!best || idx < best.idx || (idx === best.idx && area < best.area)) {
            best = { idx, area, text: t, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          }
        }
        return best ? { text: best.text, x: best.x, y: best.y } : null;
      })()`);
      if (!target) return null;
      await page.clickAt(target.x, target.y);
      return target.text;
    },
    async insertText(text) {
      await send('Input.insertText', { text });
    },
    // 按 placeholder/类型找输入框，点击聚焦后输入文本。找不到返回 false。
    async fillInput(patterns, value) {
      const target = await evaluate(`(() => {
        const pats = ${JSON.stringify(patterns)}.map((p) => new RegExp(p, 'i'));
        for (const el of document.querySelectorAll('input')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const hint = [el.placeholder, el.type, el.name, el.id, el.getAttribute('aria-label')]
            .filter(Boolean).join(' ');
          if (pats.some((p) => p.test(hint))) {
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          }
        }
        return null;
      })()`);
      if (!target) return false;
      await page.clickAt(target.x, target.y);
      await sleep(300);
      await page.insertText(value);
      return true;
    },
    async close() {
      try { await cdp.send('Browser.close', {}, undefined, 3000); } catch { /* ignore */ }
      await sleep(300);
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      if (xvfb) { try { xvfb.proc.kill('SIGKILL'); } catch { /* ignore */ } }
      if (!keepProfile) {
        try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  };
  return page;
}

// 浏览器扫码/登录等待：打开登录页，周期截图（二维码会过期刷新），
// 轮询 isLoggedIn(page) 直到成功或超时。onQr(pngBytes) 负责落盘提示。
export async function browserWaitLogin({ profileDir, url, onQr, isLoggedIn, prepare, timeoutMs = 300000 }) {
  const page = await launchPage({ profileDir, keepProfile: true });
  try {
    await page.navigate(url);
    await sleep(3000);
    if (prepare) await prepare(page).catch(() => {});
    const start = Date.now();
    let lastShot = 0;
    while (Date.now() - start < timeoutMs) {
      if (await isLoggedIn(page).catch(() => false)) {
        return { status: 'confirmed', page };
      }
      if (Date.now() - lastShot > 20000) {
        lastShot = Date.now();
        const png = await page.screenshot().catch(() => null);
        if (png && onQr) await onQr(png);
      }
      await sleep(2000);
    }
    await page.close();
    return { status: 'expired', page: null };
  } catch (e) {
    await page.close().catch(() => {});
    throw e;
  }
}

export function cookieValue(cookies, name, domainIncludes) {
  const hit = (cookies || []).find((c) => c.name === name
    && (!domainIncludes || String(c.domain || '').includes(domainIncludes)));
  return hit?.value || '';
}
