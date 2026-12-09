/**
 * Multi-User Authentication, RBAC Permissions & Registration Modes
 * Modes: 'closed' | 'open' | 'whitelist' | 'blacklist'
 */
import { sanitizeUsername } from './storage.js';

export const SESSION_COOKIE_NAME = 'bilisum_session';
const PERSIST_TTL_MS = 90 * 24 * 3600 * 1000;
const SHORT_TTL_MS = 24 * 3600 * 1000;
const USERS_KEY = 'sys/users.json';
const AUTH_CONFIG_KEY = 'sys/auth_config.json';

export const DEFAULT_USER_PERMISSIONS = {
  can_custom_ai: true,
  can_custom_smtp: true,
  can_use_system_ai: false,
  can_use_system_smtp: false,
  can_schedule_cron: true,
  can_batch_summarize: true,
  can_export: true,
  max_ups: 30,
};

export const ADMIN_PERMISSIONS = {
  can_custom_ai: true,
  can_custom_smtp: true,
  can_use_system_ai: true,
  can_use_system_smtp: true,
  can_schedule_cron: true,
  can_batch_summarize: true,
  can_export: true,
  max_ups: 0,
};

export const DEFAULT_AUTH_CONFIG = {
  register_mode: 'closed', // 'closed' | 'open' | 'whitelist' | 'blacklist'
  whitelist: [],
  blacklist: [],
  default_permissions: { ...DEFAULT_USER_PERMISSIONS },
};

function base64UrlEncode(bytes) {
  let str = '';
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

export function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

export async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return `pbkdf2$100000$${toHex(salt)}$${toHex(new Uint8Array(bits))}`;
}

export async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = parseInt(parts[1], 10) || 100000;
  const saltHex = parts[2];
  const expectedHex = parts[3];
  const salt = new Uint8Array(saltHex.match(/.{1,2}/g).map(h => parseInt(h, 16)));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return safeEqual(toHex(new Uint8Array(bits)), expectedHex);
}

async function getSigningKey(env) {
  const secret = env.SESSION_SECRET || env.CRON_TRIGGER_SECRET || env.ADMIN_PASSWORD || env.GH_TOKEN || 'bilisum-dev-secret';
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export function getCookieValue(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const p of raw.split(';')) {
    const idx = p.indexOf('=');
    if (idx < 0) continue;
    if (p.slice(0, idx).trim() === name) return decodeURIComponent(p.slice(idx + 1).trim());
  }
  return '';
}

export function buildSessionCookie(request, token, remember) {
  const isHttps = (request.url || '').startsWith('https://');
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps) attrs.push('Secure');
  if (remember) attrs.push(`Max-Age=${Math.floor(PERSIST_TTL_MS / 1000)}`);
  return attrs.join('; ');
}

export function buildClearSessionCookie(request) {
  const isHttps = (request.url || '').startsWith('https://');
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

export function sanitizePermissions(raw, isAdmin = false) {
  if (isAdmin) return { ...ADMIN_PERMISSIONS };
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    can_custom_ai: s.can_custom_ai !== undefined ? Boolean(s.can_custom_ai) : DEFAULT_USER_PERMISSIONS.can_custom_ai,
    can_custom_smtp: s.can_custom_smtp !== undefined ? Boolean(s.can_custom_smtp) : DEFAULT_USER_PERMISSIONS.can_custom_smtp,
    can_use_system_ai: Boolean(s.can_use_system_ai),
    can_use_system_smtp: Boolean(s.can_use_system_smtp),
    can_schedule_cron: s.can_schedule_cron !== undefined ? Boolean(s.can_schedule_cron) : DEFAULT_USER_PERMISSIONS.can_schedule_cron,
    can_batch_summarize: s.can_batch_summarize !== undefined ? Boolean(s.can_batch_summarize) : DEFAULT_USER_PERMISSIONS.can_batch_summarize,
    can_export: s.can_export !== undefined ? Boolean(s.can_export) : DEFAULT_USER_PERMISSIONS.can_export,
    max_ups: Math.max(0, Math.min(parseInt(s.max_ups ?? DEFAULT_USER_PERMISSIONS.max_ups, 10) || 0, 500)),
  };
}

export function sanitizeAuthConfig(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const mode = ['closed', 'open', 'whitelist', 'blacklist'].includes(s.register_mode) ? s.register_mode : 'closed';
  const cleanList = (arr) => Array.isArray(arr)
    ? [...new Set(arr.map(x => String(x || '').trim().toLowerCase()).filter(Boolean))].slice(0, 500)
    : [];
  return {
    register_mode: mode,
    whitelist: cleanList(s.whitelist),
    blacklist: cleanList(s.blacklist),
    default_permissions: sanitizePermissions(s.default_permissions, false),
    updated_at: s.updated_at || new Date().toISOString(),
  };
}

export async function readAuthConfig(storage) {
  if (!storage || !storage.isConfigured) return { ...DEFAULT_AUTH_CONFIG };
  const data = await storage.getJson(AUTH_CONFIG_KEY, null);
  return sanitizeAuthConfig(data);
}

export async function saveAuthConfig(storage, cfg) {
  const clean = sanitizeAuthConfig({ ...cfg, updated_at: new Date().toISOString() });
  await storage.putJson(AUTH_CONFIG_KEY, clean);
  return clean;
}

export async function readUsersMap(storage) {
  if (!storage || !storage.isConfigured) return {};
  const data = await storage.getJson(USERS_KEY, {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

export async function saveUsersMap(storage, map) {
  await storage.putJson(USERS_KEY, map);
}

export function getEnvAdminUsername(env) {
  return sanitizeUsername(env?.ADMIN_USERNAME || 'shiran');
}

export async function ensureEnvAdminRecord(env, storage, usersMap) {
  const adminName = getEnvAdminUsername(env);
  if (usersMap[adminName]) return usersMap[adminName];
  if (!env?.ADMIN_PASSWORD || !storage?.isConfigured) return null;
  const rec = {
    username: adminName,
    display_name: (env.ADMIN_USERNAME || 'shiran').trim(),
    role: 'admin',
    status: 'active',
    password_hash: await hashPassword(env.ADMIN_PASSWORD),
    session_version: 1,
    permissions: { ...ADMIN_PERMISSIONS },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  usersMap[adminName] = rec;
  await saveUsersMap(storage, usersMap);
  return rec;
}

export async function createSessionToken(env, user, remember = true) {
  const ttl = remember ? PERSIST_TTL_MS : SHORT_TTL_MS;
  const exp = Date.now() + ttl;
  const payload = JSON.stringify({
    u: user.username,
    role: user.role || 'user',
    sv: user.session_version || 1,
    exp,
    rem: remember ? 1 : 0,
  });
  const payloadB64 = base64UrlEncode(new TextEncoder().encode(payload));
  const key = await getSigningKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifyRawToken(tokenStr, env) {
  const parts = String(tokenStr || '').split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  try {
    const key = await getSigningKey(env);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      base64UrlDecode(sigB64),
      new TextEncoder().encode(payloadB64)
    );
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64)));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function verifySessionUser(request, env, storage) {
  const auth = request.headers.get('Authorization') || '';
  let token = '';
  if (auth.startsWith('Bearer ')) token = auth.slice(7).trim();
  if (!token) token = getCookieValue(request, SESSION_COOKIE_NAME);
  if (!token) return null;

  const payload = await verifyRawToken(token, env);
  if (!payload || !payload.u) return null;

  const uname = sanitizeUsername(payload.u);
  const adminName = getEnvAdminUsername(env);

  if (storage && storage.isConfigured) {
    const users = await readUsersMap(storage);
    let user = users[uname];
    if (!user && uname === adminName && env.ADMIN_PASSWORD) {
      user = await ensureEnvAdminRecord(env, storage, users);
    }
    if (!user) return null;
    if (user.status !== 'active') return null;
    if ((user.session_version || 1) !== (payload.sv || 1)) return null;
    return {
      username: user.username,
      display_name: user.display_name || user.username,
      role: user.role || 'user',
      permissions: sanitizePermissions(user.permissions, user.role === 'admin'),
      remember: Boolean(payload.rem),
    };
  }

  // Fallback when no storage is configured (env-only admin)
  if (uname === adminName) {
    return {
      username: adminName,
      display_name: (env.ADMIN_USERNAME || 'shiran').trim(),
      role: 'admin',
      permissions: { ...ADMIN_PERMISSIONS },
      remember: Boolean(payload.rem),
    };
  }
  return null;
}

export function canRegisterUsername(authCfg, username, inviteCode = '') {
  const uname = sanitizeUsername(username);
  const code = String(inviteCode || '').trim().toLowerCase();
  if (!uname || uname.length < 2) return { ok: false, reason: '用户名至少需要 2 个字符' };
  if (['all', 'system', 'sys', 'default', 'admin'].includes(uname) && authCfg.register_mode !== 'whitelist') {
    // Allow 'admin' only if not taken; reserve 'sys', 'system', 'default', 'all'
    if (['all', 'system', 'sys', 'default'].includes(uname)) {
      return { ok: false, reason: '该用户名为系统保留名称' };
    }
  }
  if (authCfg.register_mode === 'closed') {
    return { ok: false, reason: '当前已关闭公开注册，请联系管理员创建账号' };
  }
  if (authCfg.register_mode === 'whitelist') {
    const wl = new Set(authCfg.whitelist || []);
    if (!wl.has(uname) && !(code && wl.has(code))) {
      return { ok: false, reason: '当前为白名单注册制，您的账号或邀请码不在白名单中' };
    }
  }
  if (authCfg.register_mode === 'blacklist') {
    const bl = authCfg.blacklist || [];
    if (bl.some(b => uname === b || (b.length >= 2 && uname.includes(b)))) {
      return { ok: false, reason: '该用户名已被黑名单限制注册' };
    }
  }
  return { ok: true };
}

export function publicUserSummary(u) {
  return {
    username: u.username,
    display_name: u.display_name || u.username,
    role: u.role || 'user',
    status: u.status || 'active',
    permissions: sanitizePermissions(u.permissions, u.role === 'admin'),
    created_at: u.created_at || '',
    updated_at: u.updated_at || '',
  };
}
