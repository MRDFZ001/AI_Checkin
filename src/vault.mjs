import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

// 加密存储：照原项目 native/store.mjs 的思路精简。
// vault.key（32 字节随机主密钥，0600）+ vault.json（AES-256-GCM 密文，0600），目录 0700。
// 两个文件缺一不可，丢 key 等于丢全部账号。盘上永远是密文。
const FORMAT = 'doubao-work-vault/v1';

export function stateDir() {
  return process.env.DW_STATE_DIR || join(process.cwd(), 'data');
}

export function emptyState() {
  return {
    schema: 1, time: '09:30', enabled: true, browserCheckinEnabled: true,
    accounts: [], records: [],
  };
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort */ }
}

function keyPath(dir) { return join(dir, 'vault.key'); }
function vaultPath(dir) { return join(dir, 'vault.json'); }

export function loadKey(dir) {
  dir = dir || stateDir();
  ensureDir(dir);
  const kp = keyPath(dir);
  if (existsSync(kp)) {
    const key = readFileSync(kp);
    if (key.length !== 32) throw new Error('vault.key 长度不是 32 字节，密钥文件已损坏');
    return key;
  }
  const key = randomBytes(32);
  writeFileSync(kp, key, { mode: 0o600 });
  try { chmodSync(kp, 0o600); } catch { /* best effort */ }
  return key;
}

export function loadState(dir) {
  dir = dir || stateDir();
  ensureDir(dir);
  const vp = vaultPath(dir);
  if (!existsSync(vp)) return emptyState();
  const key = loadKey(dir);
  const raw = JSON.parse(readFileSync(vp, 'utf8'));
  if (raw.format !== FORMAT) throw new Error(`vault.json 格式不是 ${FORMAT}`);
  const nonce = Buffer.from(raw.nonce, 'base64');
  const tag = Buffer.from(raw.tag, 'base64');
  const payload = Buffer.from(raw.payload, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(`${FORMAT}:${raw.revision}`));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(payload), decipher.final()]);
  const state = JSON.parse(plain.toString('utf8'));
  if (!Array.isArray(state.accounts)) state.accounts = [];
  if (!Array.isArray(state.records)) state.records = [];
  if (state.browserCheckinEnabled === undefined) state.browserCheckinEnabled = true;
  for (const a of state.accounts) if (!a.platform) a.platform = 'doubao';
  return state;
}

export function saveState(state, dir) {
  dir = dir || stateDir();
  ensureDir(dir);
  const key = loadKey(dir);
  const revision = Date.now();
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`${FORMAT}:${revision}`));
  const payload = Buffer.concat([
    cipher.update(JSON.stringify(state), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const raw = {
    format: FORMAT,
    revision,
    nonce: nonce.toString('base64'),
    tag: tag.toString('base64'),
    payload: payload.toString('base64'),
  };
  writeFileSync(vaultPath(dir), JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(vaultPath(dir), 0o600); } catch { /* best effort */ }
  return revision;
}

export function newAccountId() { return randomUUID(); }

export function findAccount(state, idOrAlias) {
  return state.accounts.find((a) => a.id === idOrAlias || a.alias === idOrAlias);
}

export function addAccount(state, account) {
  if (state.accounts.length >= 20) throw new Error('账号已达上限 20 个');
  if (state.accounts.some((a) => a.id === account.id)) throw new Error(`账号 id ${account.id} 已存在`);
  state.accounts.push(account);
  return account;
}

export function removeAccount(state, idOrAlias) {
  const idx = state.accounts.findIndex((a) => a.id === idOrAlias || a.alias === idOrAlias);
  if (idx === -1) throw new Error(`找不到账号 ${idOrAlias}`);
  return state.accounts.splice(idx, 1)[0];
}

export function appendRecord(state, record) {
  state.records.push(record);
  if (state.records.length > 60) state.records = state.records.slice(-60);
}

export { dirname };
