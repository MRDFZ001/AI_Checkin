// 邮件提醒：零依赖 SMTP 客户端（node:net / node:tls），支持隐式 TLS（465）、
// STARTTLS（587）与明文（25），AUTH LOGIN 登录。
// 配置全部走环境变量；未配置 SMTP_HOST 时静默跳过，邮件失败绝不影响签到本身。
import net from 'node:net';
import tls from 'node:tls';
import { platformName } from './platforms/index.mjs';

export const STATUS_TEXT = {
  claimed: '签到成功（额度已领取）',
  done: '今日已签到',
  pending: '已提交，待服务端确认',
  needs_login: '登录已失效，需要重新扫码登录',
  needs_verification: '需要人工验证，请登录豆包官网处理',
  rate_limited: '被服务端限流，稍后自动重试',
  inactive: '签到活动未开启',
  ineligible: '账号不符合活动条件',
  unknown: '未知错误',
};

const SUCCESS = new Set(['claimed', 'done']);
const HARD_FAILURE = new Set([
  'needs_login', 'needs_verification', 'rate_limited', 'unknown', 'inactive', 'ineligible',
]);

// 读取邮件配置。未配置 SMTP_HOST / 发件人 / 收件人时返回 null（提醒关闭）。
export function mailConfig(env = process.env) {
  const host = (env.SMTP_HOST || '').trim();
  if (!host) return null;
  const port = Number(env.SMTP_PORT || 465);
  const secure = env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : port === 465;
  const user = (env.SMTP_USER || '').trim();
  const pass = env.SMTP_PASS || '';
  const from = (env.MAIL_FROM || user).trim();
  const to = (env.MAIL_TO || from).split(',').map((s) => s.trim()).filter(Boolean);
  const notify = (env.MAIL_NOTIFY || 'always').trim().toLowerCase();
  if (!Number.isFinite(port) || !from || !to.length) return null;
  return { host, port, secure, user, pass, from, to, notify };
}

function encodeHeader(text) {
  // RFC 2047 encoded-word，保证中文主题不乱码
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function buildMessage(cfg, subject, text) {
  const body = Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64');
  const wrapped = body.replace(/(.{76})/g, '$1\r\n');
  return [
    `From: ${cfg.from}`,
    `To: ${cfg.to.join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapped,
  ].join('\r\n');
}

// 最小 SMTP 会话：逐行读回复（含多行 250-…/250 …），每步校验状态码。
class SmtpSession {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.waiters = [];
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      this.pump();
    });
  }

  pump() {
    while (this.waiters.length) {
      const lines = this.buffer.split('\r\n');
      // 找最后一行完整回复：形如 "250 text"（第四字符为空格）且其后有换行
      let consumed = -1;
      let reply = null;
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          consumed = lines.slice(0, i + 1).join('\r\n').length + 2;
          reply = { code: Number(lines[i].slice(0, 3)), text: lines.slice(0, i + 1).join('\n') };
          break;
        }
      }
      if (!reply) return;
      this.buffer = this.buffer.slice(consumed);
      this.waiters.shift()(reply);
    }
  }

  readReply(timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SMTP 读取回复超时')), timeoutMs);
      this.waiters.push((reply) => { clearTimeout(timer); resolve(reply); });
      this.pump();
    });
  }

  async command(line, expect) {
    if (line) this.socket.write(line + '\r\n');
    const reply = await this.readReply();
    if (expect && !expect.includes(reply.code)) {
      throw new Error(`SMTP ${line ? line.split(' ')[0] : 'greeting'} 返回 ${reply.code}：${reply.text.split('\n').pop()}`);
    }
    return reply;
  }
}

function connectSocket(cfg) {
  return new Promise((resolve, reject) => {
    const socket = cfg.secure
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
      : net.connect({ host: cfg.host, port: cfg.port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('SMTP 连接超时')); }, 20000);
    socket.once(cfg.secure ? 'secureConnect' : 'connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

export async function sendMail(cfg, subject, text) {
  let socket = await connectSocket(cfg);
  try {
    let session = new SmtpSession(socket);
    await session.command(null, [220]);
    let ehlo = await session.command('EHLO localhost', [250]);
    if (!cfg.secure && /STARTTLS/i.test(ehlo.text) && process.env.SMTP_STARTTLS !== 'false') {
      await session.command('STARTTLS', [220]);
      socket = await new Promise((resolve, reject) => {
        const upgraded = tls.connect({ socket, servername: cfg.host }, () => resolve(upgraded));
        upgraded.once('error', reject);
      });
      session = new SmtpSession(socket);
      ehlo = await session.command('EHLO localhost', [250]);
    }
    if (cfg.user) {
      await session.command('AUTH LOGIN', [334]);
      await session.command(Buffer.from(cfg.user, 'utf8').toString('base64'), [334]);
      await session.command(Buffer.from(cfg.pass, 'utf8').toString('base64'), [235]);
    }
    await session.command(`MAIL FROM:<${cfg.from}>`, [250]);
    for (const rcpt of cfg.to) {
      await session.command(`RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await session.command('DATA', [354]);
    const message = buildMessage(cfg, subject, text).replace(/^\./gm, '..');
    socket.write(message + '\r\n.\r\n');
    await session.readReply().then((reply) => {
      if (reply.code !== 250) throw new Error(`SMTP DATA 返回 ${reply.code}`);
    });
    await session.command('QUIT', [221]).catch(() => {});
    return { ok: true };
  } finally {
    socket.destroy();
  }
}

// 签到结果提醒。results: [{alias, status, bizMessage?}]
// MAIL_NOTIFY: always（默认，每次运行都发）/ failure（仅出现硬失败时发）/ off（关闭）。
// pending 是中间状态，不算硬失败，避免先报失败、重试成功后无下文。
export async function notifyCheckin(results, { day, timeSec } = {}) {
  const cfg = mailConfig();
  if (!cfg || cfg.notify === 'off' || !results?.length) return { sent: false };
  const okCount = results.filter((r) => SUCCESS.has(r.status)).length;
  const failures = results.filter((r) => HARD_FAILURE.has(r.status));
  if (cfg.notify === 'failure' && !failures.length) return { sent: false };
  const subject = failures.length
    ? `AI 签到 ${day}：${okCount}/${results.length} 成功，${failures.length} 个需处理`
    : `AI 签到 ${day}：${okCount}/${results.length} 成功`;
  const lines = [
    `签到时间：${day} ${timeSec || ''}（北京时间）`,
    '',
    ...results.map((r) => `- [${platformName(r.platform)}] ${r.alias}：${STATUS_TEXT[r.status] || r.status}${r.credit ? ` +${r.credit}` : ''}${r.bizMessage ? `（${r.bizMessage}）` : ''}`),
  ];
  if (results.some((r) => r.status === 'needs_login')) {
    lines.push('', '登录失效的账号请重新扫码：docker compose exec ai-checkin node src/run.mjs login <别名>');
  }
  try {
    await sendMail(cfg, subject, lines.join('\n'));
    console.log(`邮件提醒已发送：${subject}`);
    return { sent: true };
  } catch (e) {
    console.log(`邮件提醒发送失败（不影响签到）：${e.message}`);
    return { sent: false, error: e.message };
  }
}

export async function sendTestMail() {
  const cfg = mailConfig();
  if (!cfg) {
    console.log('未配置邮件提醒：请先设置 SMTP_HOST / SMTP_USER / SMTP_PASS / MAIL_TO。');
    return 1;
  }
  try {
    await sendMail(cfg, 'AI 签到邮件提醒测试', '这是一封测试邮件。收到说明 SMTP 配置可用，签到结果将通过此邮箱提醒。');
    console.log(`测试邮件已发送到 ${cfg.to.join(', ')}。`);
    return 0;
  } catch (e) {
    console.log(`测试邮件发送失败：${e.message}`);
    return 1;
  }
}
