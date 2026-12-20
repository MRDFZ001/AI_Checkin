// AI 签到网页端：零 npm 依赖，node:http 单文件。
// 账号列表、添加账号（扫码/手机号接力）、立即签到、签到时间设置。
// 默认只监听 127.0.0.1；对外开放（WEB_HOST=0.0.0.0）时务必设置 WEB_PASSWORD。
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  beijingNow, effectiveTime, validTime, runOneAccount, runDue,
  getOrCreatePlatformAccount, finalizePlatformAccount, finalizeLogin,
  phoneLoginPrepare,
} from './run.mjs';
import { loadState, saveState, findAccount, removeAccount } from './vault.mjs';
import { PLATFORMS, platformName, isPlatformId } from './platforms/index.mjs';
import { browserPlatformLogin } from './platforms/browser-platforms.mjs';
import { browserWaitLogin, cookieValue } from './platforms/browser.mjs';
import { JIMENG_LOGIN_URL, newJimengWebId } from './platforms/jimeng.mjs';
import {
  createTraeIdentity, createPkce, buildTraeAuthUrl, parseTraeCallback,
  exchangeTraeAuthCode,
} from './platforms/trae.mjs';
import { createQoderAuthorization, pollQoderToken } from './platforms/qoder.mjs';
import { parseWorkbuddyCredential } from './platforms/workbuddy.mjs';
import { browserLogin } from './browser-login.mjs';
import { qrPng } from './qr.mjs';
import { mailConfig, notifyCheckin } from './mail.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BODY_LIMIT = 64 * 1024;
const JOB_TIMEOUT_MS = 5 * 60 * 1000;

function sendJson(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('请求体过大'), { httpCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('JSON 解析失败'), { httpCode: 400 });
  }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

// ---------- 登录 job ----------

function makeJobPrompt(job) {
  return (label) => new Promise((resolve, reject) => {
    job.state = 'need_input';
    job.promptLabel = label;
    job.message = label;
    const timer = setTimeout(() => {
      job.inputResolver = null;
      reject(new Error('等待输入超时'));
    }, JOB_TIMEOUT_MS);
    job.inputResolver = (value) => {
      clearTimeout(timer);
      job.inputResolver = null;
      job.promptLabel = null;
      job.state = 'waiting';
      resolve(String(value ?? '').trim());
    };
  });
}

function finishJob(job, exitCode) {
  job.state = 'done';
  job.message = exitCode === 0
    ? '登录完成，签到验证通过'
    : '登录完成，账号已入库；签到验证未通过，定时签到会继续跑';
}

async function runLoginJob(job, dir) {
  const { platform, alias, phone } = job;
  const onQr = async (pngBytes) => { job.qrPng = pngBytes; };
  const jobPrompt = makeJobPrompt(job);
  try {
    if (platform === 'doubao') {
      job.message = '请用豆包 App 扫码登录';
      const result = await browserLogin({
        onQr: ({ qrBytes }) => { if (qrBytes) job.qrPng = qrBytes; },
        profileDir: join(dir, 'profiles', `doubao-login-${job.id}`),
        keepProfile: false,
      });
      if (result.status !== 'confirmed') {
        throw new Error(result.status === 'expired' ? '扫码超时，请重试' : (result.error || '扫码登录失败'));
      }
      finishJob(job, await finalizeLogin(alias || undefined, dir, result.cookies, { userAgent: result.userAgent }));
      return;
    }

    if (platform === 'qoder') {
      const auth = createQoderAuthorization();
      job.qrPng = qrPng(auth.authUrl);
      job.message = `请用手机扫码登录 Qoder 并确认授权，也可以打开链接：${auth.authUrl}`;
      const deadline = Date.now() + JOB_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const session = await pollQoderToken(auth).catch(() => null);
        if (session) {
          finishJob(job, await finalizePlatformAccount(
            'qoder', alias || session.name || undefined, dir, session,
          ));
          return;
        }
        await sleep(3000);
      }
      throw new Error('扫码授权超时，请重试');
    }

    if (platform === 'workbuddy') {
      const candidates = [
        join(dir, 'codebuddy-home', '.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info'),
        join(dir, 'codebuddy-home', '.config/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info'),
      ];
      const found = candidates.find((f) => existsSync(f));
      if (!found) {
        throw new Error([
          '还没找到 CodeBuddy CLI 登录凭据。先在 NAS 上跑一次性登录容器（只需一次）：',
          'docker run --rm -it \\',
          `  -v ${dir}:/data \\`,
          '  -e HOME=/data/codebuddy-home \\',
          '  -e CODEBUDDY_INTERNET_ENVIRONMENT=internal \\',
          '  node:22-slim sh -c "npm i -g @tencent-ai/codebuddy-code --registry=https://registry.npmmirror.com && codebuddy"',
          '选 Chinese Site，把终端里的登录链接复制到浏览器微信扫码登录，登完 Ctrl+C 退出，再点一次添加 WorkBuddy，凭据会自动导入并删除。',
        ].join('\n'));
      }
      const session = parseWorkbuddyCredential(readFileSync(found, 'utf8'));
      const code = await finalizePlatformAccount('workbuddy', alias || undefined, dir, session);
      try { rmSync(join(dir, 'codebuddy-home'), { recursive: true, force: true }); } catch { /* ignore */ }
      finishJob(job, code);
      return;
    }

    if (platform === 'trae') {
      const identity = createTraeIdentity();
      const pkce = createPkce();
      const loginTraceId = randomBytes(16).toString('hex');
      const url = buildTraeAuthUrl(identity, { loginTraceId, codeChallenge: pkce.challenge });
      let captured = null;
      const callbackServer = createServer((req, res) => {
        if (req.url && req.url.startsWith('/authorize')) {
          captured = `http://127.0.0.1:17388${req.url}`;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>登录成功，可以关闭此页面</h2>');
        } else {
          res.writeHead(404); res.end();
        }
      });
      await new Promise((resolve, reject) => {
        callbackServer.once('error', reject);
        callbackServer.listen(17388, '127.0.0.1', resolve);
      }).catch((e) => {
        throw new Error(`回调监听端口 17388 被占用（${e.message}）`);
      });
      job.message = '请扫码或按页面方式登录 Trae CN';
      try {
        const { status, page } = await browserWaitLogin({
          profileDir: join(dir, 'profiles', `trae-login-${job.id}`),
          url,
          onQr,
          isLoggedIn: async () => Boolean(captured),
        });
        if (page) await page.close().catch(() => {});
        if (status !== 'confirmed' || !captured) throw new Error('登录未完成（超时），请重试');
      } finally {
        callbackServer.close();
      }
      const parsed = parseTraeCallback(captured);
      if (parsed.loginTraceId && parsed.loginTraceId !== loginTraceId) {
        throw new Error('回调与本次登录会话不匹配，请重试');
      }
      const tokens = parsed.authCode
        ? await exchangeTraeAuthCode(identity, {
          authCode: parsed.authCode, codeVerifier: pkce.verifier, host: parsed.host,
        })
        : { accessToken: parsed.accessToken || '', refreshToken: parsed.refreshToken };
      const session = {
        ...identity,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        userId: parsed.userId || '',
        name: parsed.name || '',
        host: parsed.host,
      };
      finishJob(job, await finalizePlatformAccount('trae', alias || parsed.name || undefined, dir, session));
      return;
    }

    // 浏览器扫码平台：zhipu / minimax / coze / coze-code / jimeng
    const state = loadState(dir);
    const account = getOrCreatePlatformAccount(state, platform, alias || undefined);
    saveState(state, dir);
    job.message = phone ? '手机号登录中，按提示输入' : '请扫码或按页面方式登录';
    const prepare = phone ? (page) => phoneLoginPrepare(page, jobPrompt) : undefined;
    if (platform === 'jimeng') {
      const { status, page } = await browserWaitLogin({
        profileDir: join(dir, 'profiles', `jimeng-${account.id}`),
        url: JIMENG_LOGIN_URL,
        onQr,
        prepare,
        isLoggedIn: async (p) => {
          const cookies = await p.getCookies().catch(() => []);
          return cookieValue(cookies, 'sessionid', 'jianying.com').length > 20;
        },
      });
      if (status !== 'confirmed' || !page) throw new Error('登录未完成（超时），请重试');
      const cookies = await page.getCookies().catch(() => []);
      const session = {
        sessionid: cookieValue(cookies, 'sessionid', 'jianying.com'),
        uidTt: cookieValue(cookies, 'uid_tt', 'jianying.com'),
        webId: newJimengWebId(),
      };
      await page.close().catch(() => {});
      finishJob(job, await finalizePlatformAccount('jimeng', account.alias, dir, session));
      return;
    }
    const status = await browserPlatformLogin(platform, account, dir, onQr, prepare);
    if (status !== 'confirmed') throw new Error('登录未完成（超时），请重试');
    finishJob(job, await finalizePlatformAccount(platform, account.alias, dir, null));
  } catch (e) {
    job.state = 'error';
    job.message = e.message || String(e);
  }
}

// ---------- HTTP 服务 ----------

export async function startWeb(dir, opts = {}) {
  const port = Number(opts.port || process.env.WEB_PORT || 18090);
  const host = opts.host || process.env.WEB_HOST || '127.0.0.1';
  const password = process.env.WEB_PASSWORD || '';
  // 反向代理子路径（如 https://example.com/ai）：请求带前缀时自动剥离，
  // 页面 API 调用自动带前缀；直连端口访问不受影响。
  const basePath = String(opts.basePath || process.env.WEB_BASE_PATH || '').replace(/\/$/, '');
  const authToken = randomBytes(24).toString('hex');
  const jobs = new Map();
  const authFails = new Map(); // ip -> {count, lockedUntil}，防密码爆破

  const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!isLoopback && !password) {
    console.log('⚠️ 警告：网页端监听非回环地址且未设置 WEB_PASSWORD，局域网内任何人都能操作账号与签到。请设置 WEB_PASSWORD 后重启。');
  }

  const authed = (req) => !password || parseCookies(req).ai_checkin_token === authToken;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let path = url.pathname;
      if (basePath && (path === basePath || path.startsWith(`${basePath}/`))) {
        path = path.slice(basePath.length) || '/';
      }

      if (req.method === 'GET' && path === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(PAGE_HTML.replaceAll('__BASE_PATH__', basePath));
        return;
      }

      if (req.method === 'POST' && path === '/api/auth') {
        const ip = req.socket.remoteAddress || 'unknown';
        const fail = authFails.get(ip);
        if (fail && fail.lockedUntil > Date.now()) {
          sendJson(res, 429, { error: '尝试次数过多，请 5 分钟后再试' });
          return;
        }
        const body = await readJsonBody(req);
        if (!password || body.password === password) {
          authFails.delete(ip);
          sendJson(res, 200, { ok: true }, {
            'Set-Cookie': `ai_checkin_token=${authToken}; HttpOnly; SameSite=Lax; Path=/`,
          });
        } else {
          const entry = authFails.get(ip) || { count: 0, lockedUntil: 0 };
          entry.count += 1;
          if (entry.count >= 5) { entry.lockedUntil = Date.now() + 5 * 60 * 1000; entry.count = 0; }
          authFails.set(ip, entry);
          sendJson(res, 401, { error: '密码不正确' });
        }
        return;
      }

      if (!path.startsWith('/api/')) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      if (!authed(req)) {
        sendJson(res, 401, { error: '需要登录' });
        return;
      }

      if (req.method === 'GET' && path === '/api/status') {
        const state = loadState(dir);
        sendJson(res, 200, {
          time: effectiveTime(state),
          enabled: state.enabled,
          mailNotify: mailConfig()?.notify || '未配置',
          accounts: state.accounts.map((a) => ({
            id: a.id,
            platform: a.platform || 'doubao',
            platformName: platformName(a.platform),
            alias: a.alias,
            state: a.state,
            lastCheckin: a.lastCheckin
              ? { day: a.lastCheckin.day, status: a.lastCheckin.status }
              : null,
          })),
          platforms: Object.values(PLATFORMS).map((p) => ({
            id: p.id, name: p.name, loginKind: p.loginKind,
          })),
        });
        return;
      }

      if (req.method === 'POST' && path === '/api/checkin') {
        const body = await readJsonBody(req);
        const state = loadState(dir);
        let results;
        if (body.id) {
          const account = findAccount(state, body.id);
          if (!account) { sendJson(res, 404, { error: '找不到账号' }); return; }
          const r = await runOneAccount(state, account, dir, { force: true });
          results = [{ alias: account.alias, platform: account.platform || 'doubao', ...r }];
        } else {
          results = await runDue(state, dir, { force: true });
        }
        if (results.length) await notifyCheckin(results, beijingNow());
        sendJson(res, 200, {
          results: results.map((r) => ({
            alias: r.alias,
            platform: r.platform,
            status: r.status,
            credit: r.credit,
            bizMessage: r.bizMessage,
          })),
        });
        return;
      }

      if (req.method === 'POST' && path === '/api/settings') {
        const body = await readJsonBody(req);
        const state = loadState(dir);
        if (body.time !== undefined) {
          if (!validTime(body.time)) { sendJson(res, 400, { error: '时间格式不对，用 HH:MM' }); return; }
          state.time = body.time;
        }
        if (body.enabled !== undefined) state.enabled = Boolean(body.enabled);
        saveState(state, dir);
        sendJson(res, 200, { ok: true, time: effectiveTime(state), enabled: state.enabled });
        return;
      }

      if (req.method === 'POST' && path === '/api/remove') {
        const body = await readJsonBody(req);
        const state = loadState(dir);
        try {
          const removed = removeAccount(state, body.id);
          saveState(state, dir);
          sendJson(res, 200, { ok: true, alias: removed.alias });
        } catch (e) {
          sendJson(res, 404, { error: e.message });
        }
        return;
      }

      if (req.method === 'POST' && path === '/api/login') {
        const body = await readJsonBody(req);
        if (!isPlatformId(body.platform)) {
          sendJson(res, 400, { error: '平台不存在' });
          return;
        }
        const active = [...jobs.values()].some(
          (j) => j.state === 'waiting' || j.state === 'need_input',
        );
        if (active) {
          sendJson(res, 409, { error: '已有登录进行中' });
          return;
        }
        const job = {
          id: randomUUID(),
          platform: body.platform,
          alias: body.alias ? String(body.alias).trim() : '',
          phone: Boolean(body.phone),
          state: 'waiting',
          message: '登录准备中……',
          promptLabel: null,
          qrPng: null,
          inputResolver: null,
        };
        jobs.set(job.id, job);
        runLoginJob(job, dir); // 异步执行，前端轮询状态
        sendJson(res, 200, { jobId: job.id });
        return;
      }

      const jobMatch = path.match(/^\/api\/login\/([^/]+)(\/qr\.png|\/input)?$/);
      if (jobMatch) {
        const job = jobs.get(jobMatch[1]);
        if (!job) { sendJson(res, 404, { error: '登录任务不存在' }); return; }
        if (req.method === 'GET' && !jobMatch[2]) {
          sendJson(res, 200, {
            state: job.state,
            message: job.message,
            promptLabel: job.promptLabel,
            hasQr: Boolean(job.qrPng),
          });
          return;
        }
        if (req.method === 'GET' && jobMatch[2] === '/qr.png') {
          if (!job.qrPng) { sendJson(res, 404, { error: '二维码未生成' }); return; }
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          res.end(job.qrPng);
          return;
        }
        if (req.method === 'POST' && jobMatch[2] === '/input') {
          const body = await readJsonBody(req);
          if (!job.inputResolver) { sendJson(res, 409, { error: '当前不需要输入' }); return; }
          job.inputResolver(body.value);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      sendJson(res, e.httpCode || 500, { error: e.message || '服务器错误' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  console.log(`AI 签到网页端已启动：http://${host}:${port}/`);
  return server;
}

// ---------- 单页前端 ----------
const PAGE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI 签到</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
         background:#111418; color:#e8eaed; }
  main { max-width:640px; margin:0 auto; padding:20px 16px 48px; }
  h1 { font-size:22px; margin:8px 0 4px; }
  .sub { color:#9aa0a6; font-size:13px; margin-bottom:20px; }
  section { background:#1b1f24; border:1px solid #2a2f36; border-radius:12px;
            padding:16px; margin-bottom:16px; }
  h2 { font-size:16px; margin:0 0 12px; }
  .acct { display:flex; align-items:center; gap:10px; padding:10px 0;
          border-bottom:1px solid #262b31; }
  .acct:last-child { border-bottom:none; }
  .acct .info { flex:1; min-width:0; }
  .acct .name { font-weight:600; }
  .acct .meta { color:#9aa0a6; font-size:12px; margin-top:2px; }
  .badge { font-size:11px; padding:2px 8px; border-radius:99px; background:#2a2f36; color:#c8ccd2; }
  .badge.ok { background:#14361f; color:#7ee2a0; }
  .badge.bad { background:#3d1a1a; color:#ff9c9c; }
  button { background:#2f6fed; color:#fff; border:none; border-radius:8px;
           padding:9px 16px; font-size:14px; cursor:pointer; }
  button:active { opacity:.8; }
  button.ghost { background:#2a2f36; color:#e8eaed; }
  button.danger { background:transparent; color:#ff9c9c; padding:6px 8px; }
  button:disabled { opacity:.5; }
  input, select { background:#111418; color:#e8eaed; border:1px solid #2a2f36;
                  border-radius:8px; padding:9px 10px; font-size:14px; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  .row > * { margin-bottom:8px; }
  label.check { display:flex; align-items:center; gap:6px; font-size:14px; color:#c8ccd2; }
  #loginBox { display:none; text-align:center; }
  #qrImg { width:min(300px,80vw); border-radius:8px; background:#fff; padding:8px; }
  #loginMsg { white-space:pre-wrap; text-align:left; font-size:13px; color:#c8ccd2;
              word-break:break-all; margin:12px 0; }
  #authBox { display:none; }
  .empty { color:#9aa0a6; font-size:14px; }
  #toast { position:fixed; left:50%; bottom:28px; transform:translateX(-50%);
           background:#2a2f36; color:#e8eaed; padding:10px 18px; border-radius:99px;
           font-size:14px; display:none; max-width:90vw; text-align:center; }
</style>
</head>
<body>
<main>
  <h1>AI 签到</h1>
  <div class="sub" id="summary">加载中……</div>

  <section id="authBox">
    <h2>输入访问密码</h2>
    <div class="row">
      <input type="password" id="password" placeholder="网页端密码" style="flex:1">
      <button onclick="doAuth()">登录</button>
    </div>
  </section>

  <div id="app" style="display:none">
    <section>
      <h2>账号</h2>
      <div id="accounts"></div>
      <div class="row" style="margin-top:12px">
        <button id="checkinBtn" onclick="checkinAll()">立即签到（全部）</button>
      </div>
      <div id="checkinResult" class="sub" style="margin:8px 0 0"></div>
    </section>

    <section>
      <h2>添加账号</h2>
      <div class="row">
        <select id="platform"></select>
        <input id="alias" placeholder="别名（可选）" style="flex:1;min-width:120px">
      </div>
      <div class="row">
        <label class="check"><input type="checkbox" id="phone"> 手机号+验证码登录</label>
        <button id="loginBtn" onclick="startLogin()">开始登录</button>
      </div>
      <div id="loginBox">
        <img id="qrImg" alt="登录二维码">
        <div id="loginMsg"></div>
        <div class="row" id="inputRow" style="display:none;justify-content:center">
          <input id="jobInput" style="flex:1;min-width:160px">
          <button onclick="submitInput()">提交</button>
        </div>
      </div>
    </section>

    <section>
      <h2>设置</h2>
      <div class="row">
        <label>签到时间 <input type="time" id="time"></label>
        <label class="check"><input type="checkbox" id="enabled"> 自动签到总开关</label>
        <button class="ghost" onclick="saveSettings()">保存</button>
      </div>
    </section>
  </div>
</main>
<div id="toast"></div>
<script>
var BASE = '__BASE_PATH__';
var jobId = null, pollTimer = null;
function toast(msg) {
  var t = document.getElementById('toast');
  t.textContent = msg; t.style.display = 'block';
  setTimeout(function(){ t.style.display = 'none'; }, 3500);
}
function api(path, opts) {
  return fetch(BASE + path, Object.assign({headers:{'Content-Type':'application/json'}}, opts || {}))
    .then(function(r){ return r.json().then(function(j){ return {code:r.status, body:j}; }); });
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
  });
}
function loadStatus() {
  return api('/api/status').then(function(r){
    if (r.code === 401) {
      document.getElementById('authBox').style.display = 'block';
      document.getElementById('app').style.display = 'none';
      document.getElementById('summary').textContent = '需要先输入访问密码';
      return;
    }
    var s = r.body;
    document.getElementById('authBox').style.display = 'none';
    document.getElementById('app').style.display = 'block';
    document.getElementById('summary').textContent =
      '每天 ' + s.time + '（北京时间）自动签到 · 总开关' + (s.enabled ? '开' : '关') +
      ' · 邮件提醒：' + s.mailNotify + ' · ' + s.accounts.length + ' 个账号';
    document.getElementById('time').value = s.time;
    document.getElementById('enabled').checked = s.enabled;
    var sel = document.getElementById('platform');
    if (!sel.options.length) {
      s.platforms.forEach(function(p){
        var o = document.createElement('option');
        o.value = p.id; o.textContent = p.name;
        sel.appendChild(o);
      });
    }
    var box = document.getElementById('accounts');
    if (!s.accounts.length) {
      box.innerHTML = '<div class="empty">暂无账号，在下面添加。</div>';
      return;
    }
    box.innerHTML = s.accounts.map(function(a){
      var last = a.lastCheckin ? a.lastCheckin.day + ' ' + a.lastCheckin.status : '未跑过';
      var cls = a.state === 'ready' ? 'badge ok' : 'badge bad';
      return '<div class="acct"><div class="info">' +
        '<div class="name">[' + esc(a.platformName) + '] ' + esc(a.alias) + '</div>' +
        '<div class="meta">上次签到：' + esc(last) + '</div></div>' +
        '<span class="' + cls + '">' + esc(a.state) + '</span>' +
        '<button class="ghost" onclick="checkinOne(\\'' + a.id + '\\')">签到</button>' +
        '<button class="danger" onclick="removeAcct(\\'' + a.id + '\\',\\'' + esc(a.alias) + '\\')">删除</button></div>';
    }).join('');
  }).catch(function(){ toast('加载失败，请刷新'); });
}
function doAuth() {
  api('/api/auth', {method:'POST', body:JSON.stringify({
    password: document.getElementById('password').value
  })}).then(function(r){
    if (r.code === 200) loadStatus(); else toast(r.body.error || '密码不正确');
  });
}
function showResults(results) {
  document.getElementById('checkinResult').textContent = results.length
    ? results.map(function(r){
        return r.alias + '：' + r.status + (r.credit ? ' +' + r.credit : '') +
          (r.bizMessage ? '（' + r.bizMessage + '）' : '');
      }).join('；')
    : '今天没有需要签到的账号';
}
function checkinAll() {
  var btn = document.getElementById('checkinBtn');
  btn.disabled = true; btn.textContent = '签到中……';
  api('/api/checkin', {method:'POST', body:'{}'}).then(function(r){
    showResults(r.body.results || []);
    loadStatus();
  }).finally(function(){ btn.disabled = false; btn.textContent = '立即签到（全部）'; });
}
function checkinOne(id) {
  api('/api/checkin', {method:'POST', body:JSON.stringify({id:id})}).then(function(r){
    showResults(r.body.results || []);
    loadStatus();
  });
}
function removeAcct(id, alias) {
  if (!confirm('删除账号「' + alias + '」？')) return;
  api('/api/remove', {method:'POST', body:JSON.stringify({id:id})}).then(loadStatus);
}
function saveSettings() {
  api('/api/settings', {method:'POST', body:JSON.stringify({
    time: document.getElementById('time').value,
    enabled: document.getElementById('enabled').checked
  })}).then(function(r){
    toast(r.code === 200 ? '已保存' : (r.body.error || '保存失败'));
    loadStatus();
  });
}
function startLogin() {
  var btn = document.getElementById('loginBtn');
  btn.disabled = true;
  api('/api/login', {method:'POST', body:JSON.stringify({
    platform: document.getElementById('platform').value,
    alias: document.getElementById('alias').value,
    phone: document.getElementById('phone').checked
  })}).then(function(r){
    if (r.code !== 200) { toast(r.body.error || '启动登录失败'); btn.disabled = false; return; }
    jobId = r.body.jobId;
    document.getElementById('loginBox').style.display = 'block';
    document.getElementById('loginMsg').textContent = '登录准备中……';
    pollTimer = setInterval(pollJob, 2000);
    pollJob();
  });
}
function pollJob() {
  if (!jobId) return;
  api('/api/login/' + jobId).then(function(r){
    var j = r.body;
    document.getElementById('loginMsg').textContent = j.message || '';
    if (j.hasQr) {
      document.getElementById('qrImg').src = BASE + '/api/login/' + jobId + '/qr.png?t=' + Date.now();
      document.getElementById('qrImg').style.display = 'inline-block';
    } else {
      document.getElementById('qrImg').style.display = 'none';
    }
    var row = document.getElementById('inputRow');
    if (j.state === 'need_input') {
      row.style.display = 'flex';
      document.getElementById('jobInput').placeholder = j.promptLabel || '';
    } else {
      row.style.display = 'none';
    }
    if (j.state === 'done' || j.state === 'error') {
      clearInterval(pollTimer);
      document.getElementById('loginBtn').disabled = false;
      toast(j.state === 'done' ? '登录完成' : '登录失败');
      loadStatus();
    }
  });
}
function submitInput() {
  var v = document.getElementById('jobInput').value;
  api('/api/login/' + jobId + '/input', {method:'POST', body:JSON.stringify({value:v})})
    .then(function(){ document.getElementById('jobInput').value = ''; pollJob(); });
}
loadStatus();
</script>
</body>
</html>`;
