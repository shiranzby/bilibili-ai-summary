/**
 * Main Backend Router & Handlers for Bilibili AI Summary (Pure Cloudflare Edition)
 * - Storage: D1 / Turso / R2 via createStorage(env)
 * - Auth: Multi-user RBAC + closed/open/whitelist/blacklist registration
 * - Execution: Native Cloudflare Workers pipeline (no GitHub Actions required)
 * - Email: Native SMTP over cloudflare:sockets
 */
import { createStorage, userKey, sanitizeUsername } from './storage.js';
import {
  verifySessionUser,
  createSessionToken,
  buildSessionCookie,
  buildClearSessionCookie,
  readAuthConfig,
  saveAuthConfig,
  readUsersMap,
  saveUsersMap,
  ensureEnvAdminRecord,
  hashPassword,
  verifyPassword,
  canRegisterUsername,
  sanitizePermissions,
  publicUserSummary,
  getEnvAdminUsername,
  safeEqual,
  ADMIN_PERMISSIONS,
} from './auth.js';
import { sendSmtpEmail, buildSummaryEmailHtml } from './smtp.js';
import {
  readUserSettings,
  saveUserSettings,
  maskUserSettingsForClient,
  resolveAiRuntime,
  resolveSmtpRuntime,
  discoverOpenAiModels,
  callOpenAiChat,
  runNativeCloudflarePipeline,
  isMaskedSecret,
} from './pipeline.js';

const MAX_RESULTS = 20;
const BILI_PROXY_DEF = 'https://bilisum-bili-proxy.vercel.app';
const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const GH_OWNER_DEF = 'shiranzby';
const GH_REPO_DEF = 'bilibili-ai-summary';

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Monitor-Token, X-Cron-Secret',
};

// Default monitor config has EMPTY up_list — no hardcoded personal test UPs!
export const DEFAULT_MONITOR_CONFIG = {
  enabled: false,
  schedule_mode: 'times',
  times_cst: ['08:00', '20:00'],
  cron_utc: '0 0,12 * * *',
  up_list: [],
  email_style: 'editorial',
  merge_emails: true,
  smtp_to: '',
  check_window_hours: 72,
  max_videos_per_run: 5,
};

export const DEFAULT_LIBRARY = {
  summary_folders: [
    { id: 'tech', name: '科技', color: '#2563EB' },
    { id: 'history', name: '历史', color: '#D97706' },
    { id: 'game', name: '游戏', color: '#7C3AED' },
    { id: 'software', name: '软件', color: '#059669' },
  ],
  up_folders: [
    { id: 'up_news', name: '国际时政', color: '#E11D48' },
    { id: 'up_tech', name: '数码科技', color: '#2563EB' },
    { id: 'up_know', name: '知识科普', color: '#059669' },
    { id: 'up_fun', name: '趣味娱乐', color: '#D97706' },
  ],
  fav_folders: [
    { id: 'fav_default', name: '默认收藏夹', color: '#FB7299' },
  ],
  job_tags: {},
  up_tags: {},
  fav_folder_map: {},
  watch_later: [],
  favorites: [],
};

function uuid() { return crypto.randomUUID(); }
function nowISO() { return new Date().toISOString(); }

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function errorResponse(message, status = 400) {
  return jsonResponse({ error: message }, status);
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, must-revalidate',
    },
  });
}

function formatSecDuration(sec) {
  const n = parseInt(sec, 10);
  if (!Number.isFinite(n) || n <= 0) return '';
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function cstTimesToUtcCron(timesCst, scheduleMode, customCron) {
  if (scheduleMode === 'every_6h') return '0 */6 * * *';
  if (scheduleMode === 'every_12h') return '0 0,12 * * *';
  if (scheduleMode === 'custom' && customCron && customCron.trim().split(/\s+/).length === 5) {
    return customCron.trim();
  }
  const valid = (Array.isArray(timesCst) ? timesCst : [])
    .map(t => String(t || '').trim())
    .filter(t => /^\d{1,2}:\d{2}$/.test(t));
  if (valid.length === 0) return '0 0,12 * * *';
  const firstMin = parseInt(valid[0].split(':')[1], 10);
  const minute = Number.isFinite(firstMin) && firstMin >= 0 && firstMin <= 59 ? firstMin : 0;
  const utcHours = [];
  for (const t of valid) {
    const h = parseInt(t.split(':')[0], 10);
    if (Number.isFinite(h) && h >= 0 && h <= 23) {
      const uh = (h - 8 + 24) % 24;
      if (!utcHours.includes(uh)) utcHours.push(uh);
    }
  }
  utcHours.sort((a, b) => a - b);
  return `${minute} ${utcHours.join(',')} * * *`;
}

// ─── Folder / Library Sanitization (Fixed: allows deleting all tags/folders!) ───
function sanitizeFolderList(arr, fallback, allowEmpty = true) {
  if (!Array.isArray(arr)) return fallback.map(f => ({ ...f }));
  if (arr.length === 0) return allowEmpty ? [] : fallback.map(f => ({ ...f }));
  const seen = new Set();
  const out = [];
  for (const f of arr.slice(0, 40)) {
    const id = String(f?.id || '').trim().slice(0, 32) || ('f_' + Date.now() + '_' + out.length);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(f?.name || '').trim().slice(0, 20) || '未命名',
      color: /^#[0-9a-fA-F]{3,8}$/.test(String(f?.color || '')) ? String(f.color) : '#2563EB',
    });
  }
  return out;
}

export function sanitizeLibrary(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const legacyFolders = Array.isArray(src.folders) ? src.folders : undefined;
  const summary_folders = sanitizeFolderList(
    src.summary_folders !== undefined ? src.summary_folders : legacyFolders,
    DEFAULT_LIBRARY.summary_folders,
    true
  );
  const up_folders = sanitizeFolderList(src.up_folders, DEFAULT_LIBRARY.up_folders, true);
  const fav_folders = sanitizeFolderList(src.fav_folders, DEFAULT_LIBRARY.fav_folders, false);

  const cleanTagMap = (m, validSet) => {
    const out = {};
    if (m && typeof m === 'object') {
      Object.keys(m).slice(0, 500).forEach(k => {
        const arr = Array.isArray(m[k]) ? [...new Set(m[k].map(String).filter(id => validSet.has(id)))] : [];
        if (arr.length) out[String(k)] = arr;
      });
    }
    return out;
  };
  const cleanVidList = (arr) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const v of arr) {
      if (!v || !v.bvid) continue;
      const bvid = String(v.bvid).trim();
      if (!bvid || seen.has(bvid)) continue;
      seen.add(bvid);
      out.push({
        bvid,
        job_id: String(v.job_id || ''),
        mid: Number(v.mid) || 0,
        title: String(v.title || bvid).slice(0, 180),
        author: String(v.author || '').slice(0, 60),
        face: String(v.face || '').slice(0, 300),
        pic: String(v.pic || '').slice(0, 300),
        duration: String(v.duration || '').slice(0, 20),
        play: Number(v.play) || 0,
        danmaku: Number(v.danmaku) || 0,
        created: Number(v.created) || 0,
        url: String(v.url || `https://www.bilibili.com/video/${bvid}`).slice(0, 300),
        added_at: String(v.added_at || nowISO()),
      });
      if (out.length >= 300) break;
    }
    return out;
  };

  const sumSet = new Set(summary_folders.map(f => f.id));
  const upSet = new Set(up_folders.map(f => f.id));
  const favSet = new Set(fav_folders.map(f => f.id));

  return {
    folders: summary_folders,
    summary_folders,
    up_folders,
    fav_folders,
    job_tags: cleanTagMap(src.job_tags, sumSet),
    up_tags: cleanTagMap(src.up_tags, upSet),
    fav_folder_map: cleanTagMap(src.fav_folder_map, favSet),
    watch_later: cleanVidList(src.watch_later),
    favorites: cleanVidList(src.favorites),
    updated_at: src.updated_at || nowISO(),
  };
}

// ─── Per-User Storage Helpers ───
async function readUserMonitorConfig(storage, username) {
  if (!storage.isConfigured) return { ...DEFAULT_MONITOR_CONFIG };
  const saved = await storage.getJson(userKey(username, 'monitor.json'), null);
  if (!saved) return { ...DEFAULT_MONITOR_CONFIG };
  const merged = { ...DEFAULT_MONITOR_CONFIG, ...saved };
  merged.up_list = Array.isArray(merged.up_list)
    ? merged.up_list.map(u => ({
        mid: Number(u.mid),
        name: u.name || String(u.mid),
        face: String(u.face || '').replace(/^http:\/\//, 'https://'),
      })).filter(u => Number.isFinite(u.mid) && u.mid > 0)
    : [];
  return merged;
}

async function readUserLibrary(storage, username) {
  if (!storage.isConfigured) return sanitizeLibrary(DEFAULT_LIBRARY);
  const raw = await storage.getJson(userKey(username, 'library.json'), null);
  return sanitizeLibrary(raw || DEFAULT_LIBRARY);
}

async function readUserMonitorArchive(storage, username) {
  if (!storage.isConfigured) return [];
  const data = await storage.getJson(userKey(username, 'monitor_archive.json'), null);
  return Array.isArray(data?.videos) ? data.videos : [];
}

// ─── Auth Handlers ───
async function handleLogin(request, env, storage) {
  const body = await request.json().catch(() => ({}));
  const rawUser = String(body.username || '').trim();
  const password = String(body.password || '');
  const remember = body.remember !== false;
  if (!rawUser || !password) return errorResponse('请输入用户名和密码', 400);

  const uname = sanitizeUsername(rawUser);
  const adminName = getEnvAdminUsername(env);

  if (storage.isConfigured) {
    const users = await readUsersMap(storage);
    let user = users[uname];
    if (!user && uname === adminName && env.ADMIN_PASSWORD) {
      if (safeEqual(password, env.ADMIN_PASSWORD)) {
        user = await ensureEnvAdminRecord(env, storage, users);
      }
    }
    if (!user) return errorResponse('账号或密码错误', 401);
    if (user.status !== 'active') return errorResponse('该账号已被管理员禁用', 403);

    let passOk = await verifyPassword(password, user.password_hash);
    // Allow env ADMIN_PASSWORD as emergency recovery for env admin
    if (!passOk && uname === adminName && env.ADMIN_PASSWORD && safeEqual(password, env.ADMIN_PASSWORD)) {
      passOk = true;
    }
    if (!passOk) return errorResponse('账号或密码错误', 401);

    const token = await createSessionToken(env, user, remember);
    return jsonResponse(
      { ok: true, user: publicUserSummary(user), username: user.username, role: user.role, permissions: sanitizePermissions(user.permissions, user.role === 'admin'), token, remember },
      200,
      { 'Set-Cookie': buildSessionCookie(request, token, remember) }
    );
  }

  // Env-only fallback
  if (!env.ADMIN_PASSWORD) return errorResponse('服务端尚未配置 ADMIN_PASSWORD Secret', 503);
  if (!safeEqual(uname, adminName) || !safeEqual(password, env.ADMIN_PASSWORD)) {
    return errorResponse('账号或密码错误', 401);
  }
  const envUser = { username: adminName, display_name: rawUser, role: 'admin', session_version: 1, permissions: ADMIN_PERMISSIONS };
  const token = await createSessionToken(env, envUser, remember);
  return jsonResponse(
    { ok: true, user: publicUserSummary(envUser), username: adminName, role: 'admin', permissions: ADMIN_PERMISSIONS, token, remember },
    200,
    { 'Set-Cookie': buildSessionCookie(request, token, remember) }
  );
}

async function handleRegisterInfo(env, storage) {
  if (!storage.isConfigured) return jsonResponse({ register_mode: 'closed', storage_driver: storage.driver });
  const cfg = await readAuthConfig(storage);
  return jsonResponse({ register_mode: cfg.register_mode, storage_driver: storage.driver });
}

async function handleRegister(request, env, storage) {
  if (!storage.isConfigured) return errorResponse('未配置持久化数据库 (D1 / Turso / R2)，暂不支持注册', 503);
  const body = await request.json().catch(() => ({}));
  const rawUser = String(body.username || '').trim();
  const password = String(body.password || '');
  const inviteCode = String(body.invite_code || '').trim();
  if (!rawUser || password.length < 6) {
    return errorResponse('用户名不能为空且密码至少 6 位', 400);
  }

  const authCfg = await readAuthConfig(storage);
  const check = canRegisterUsername(authCfg, rawUser, inviteCode);
  if (!check.ok) return errorResponse(check.reason, 403);

  const uname = sanitizeUsername(rawUser);
  const users = await readUsersMap(storage);
  if (users[uname] || uname === getEnvAdminUsername(env)) {
    return errorResponse('该用户名已被占用', 409);
  }

  const now = nowISO();
  const newUser = {
    username: uname,
    display_name: rawUser.slice(0, 32),
    role: 'user',
    status: 'active',
    password_hash: await hashPassword(password),
    session_version: 1,
    permissions: sanitizePermissions(authCfg.default_permissions, false),
    created_at: now,
    updated_at: now,
  };
  users[uname] = newUser;
  await saveUsersMap(storage, users);

  const token = await createSessionToken(env, newUser, true);
  return jsonResponse(
    { ok: true, user: publicUserSummary(newUser), username: newUser.username, role: 'user', permissions: newUser.permissions, token },
    201,
    { 'Set-Cookie': buildSessionCookie(request, token, true) }
  );
}

async function handleAuthMe(request, env, storage) {
  const sess = await verifySessionUser(request, env, storage);
  if (!sess) return jsonResponse({ authenticated: false, username: '' });
  return jsonResponse({
    authenticated: true,
    username: sess.username,
    display_name: sess.display_name,
    role: sess.role,
    permissions: sess.permissions,
    storage_driver: storage.driver,
  });
}

async function handleLogout(request) {
  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': buildClearSessionCookie(request) });
}

async function handleChangePassword(request, env, storage, sess) {
  if (!storage.isConfigured) return errorResponse('未配置持久化存储', 503);
  const body = await request.json().catch(() => ({}));
  const oldPass = String(body.old_password || '');
  const newPass = String(body.new_password || '');
  if (newPass.length < 6) return errorResponse('新密码至少 6 位', 400);

  const users = await readUsersMap(storage);
  let user = users[sess.username];
  if (!user && sess.username === getEnvAdminUsername(env)) {
    user = await ensureEnvAdminRecord(env, storage, users);
  }
  if (!user) return errorResponse('用户不存在', 404);

  const ok = await verifyPassword(oldPass, user.password_hash);
  if (!ok) return errorResponse('原密码错误', 401);

  user.password_hash = await hashPassword(newPass);
  user.session_version = (user.session_version || 1) + 1;
  user.updated_at = nowISO();
  users[sess.username] = user;
  await saveUsersMap(storage, users);

  const token = await createSessionToken(env, user, sess.remember);
  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': buildSessionCookie(request, token, sess.remember) });
}

// ─── Admin User & Registration Management ───
async function handleAdminListUsers(storage, sess) {
  if (sess.role !== 'admin') return errorResponse('需要管理员权限', 403);
  const usersMap = await readUsersMap(storage);
  const authCfg = await readAuthConfig(storage);
  const users = Object.values(usersMap).map(publicUserSummary);
  return jsonResponse({ ok: true, users, auth_config: authCfg, storage_driver: storage.driver });
}

async function handleAdminUpsertUser(request, env, storage, sess) {
  if (sess.role !== 'admin') return errorResponse('需要管理员权限', 403);
  if (!storage.isConfigured) return errorResponse('未配置存储后端', 503);

  const body = await request.json().catch(() => ({}));
  const rawName = String(body.username || '').trim();
  const uname = sanitizeUsername(rawName);
  if (!uname || uname.length < 2) return errorResponse('无效的用户名', 400);

  const users = await readUsersMap(storage);
  const existing = users[uname];
  const now = nowISO();

  if (existing) {
    if (body.display_name) existing.display_name = String(body.display_name).trim().slice(0, 32);
    if (body.status && ['active', 'disabled'].includes(body.status) && uname !== sess.username) {
      existing.status = body.status;
    }
    if (body.role && ['admin', 'user'].includes(body.role) && uname !== getEnvAdminUsername(env)) {
      existing.role = body.role;
    }
    if (body.permissions) {
      existing.permissions = sanitizePermissions(body.permissions, existing.role === 'admin');
    }
    if (body.password && String(body.password).length >= 6) {
      existing.password_hash = await hashPassword(body.password);
      existing.session_version = (existing.session_version || 1) + 1;
    }
    if (body.force_logout) {
      existing.session_version = (existing.session_version || 1) + 1;
    }
    existing.updated_at = now;
    users[uname] = existing;
    await saveUsersMap(storage, users);
    return jsonResponse({ ok: true, user: publicUserSummary(existing) });
  }

  const password = String(body.password || '');
  if (password.length < 6) return errorResponse('新建账号密码至少 6 位', 400);
  const role = body.role === 'admin' ? 'admin' : 'user';
  const rec = {
    username: uname,
    display_name: rawName.slice(0, 32),
    role,
    status: 'active',
    password_hash: await hashPassword(password),
    session_version: 1,
    permissions: sanitizePermissions(body.permissions, role === 'admin'),
    created_at: now,
    updated_at: now,
  };
  users[uname] = rec;
  await saveUsersMap(storage, users);
  return jsonResponse({ ok: true, user: publicUserSummary(rec) }, 201);
}

async function handleAdminDeleteUser(env, storage, sess, targetName) {
  if (sess.role !== 'admin') return errorResponse('需要管理员权限', 403);
  const uname = sanitizeUsername(targetName);
  if (uname === sess.username || uname === getEnvAdminUsername(env)) {
    return errorResponse('不能删除当前管理员账号', 400);
  }
  const users = await readUsersMap(storage);
  if (!users[uname]) return errorResponse('账号不存在', 404);
  delete users[uname];
  await saveUsersMap(storage, users);
  // Clean up user data keys
  const keys = await storage.listKeys(`u/${uname}/`, 500);
  await Promise.all(keys.map(k => storage.delete(k).catch(() => {})));
  return jsonResponse({ ok: true, deleted: uname });
}

async function handleAdminSaveAuthConfig(request, storage, sess) {
  if (sess.role !== 'admin') return errorResponse('需要管理员权限', 403);
  const body = await request.json().catch(() => ({}));
  const saved = await saveAuthConfig(storage, body);
  return jsonResponse({ ok: true, auth_config: saved });
}

// ─── User Settings (AI/STT & SMTP) + Model Discovery + Test Email ───
async function handleGetUserSettings(storage, sess) {
  const settings = await readUserSettings(storage, sess.username);
  return jsonResponse({
    ok: true,
    settings: maskUserSettingsForClient(settings),
    permissions: sess.permissions,
  });
}

async function handleSaveUserSettings(request, storage, sess) {
  const body = await request.json().catch(() => ({}));
  const prev = await readUserSettings(storage, sess.username);
  const patch = {};
  if (body.ai !== undefined) {
    if (!sess.permissions.can_custom_ai && sess.role !== 'admin') {
      return errorResponse('管理员未开启您的自定义 AI / 语音转文字配置权限', 403);
    }
    patch.ai = body.ai;
  } else {
    patch.ai = prev.ai;
  }
  if (body.smtp !== undefined) {
    if (!sess.permissions.can_custom_smtp && sess.role !== 'admin') {
      return errorResponse('管理员未开启您的自定义 SMTP 邮箱配置权限', 403);
    }
    patch.smtp = body.smtp;
  } else {
    patch.smtp = prev.smtp;
  }
  const saved = await saveUserSettings(storage, sess.username, patch);
  return jsonResponse({ ok: true, settings: maskUserSettingsForClient(saved) });
}

async function handleDiscoverModels(request, storage, sess) {
  if (!sess.permissions.can_custom_ai && sess.role !== 'admin') {
    return errorResponse('管理员未开启您的自定义 AI 配置权限', 403);
  }
  const body = await request.json().catch(() => ({}));
  const baseUrl = String(body.base_url || '').trim();
  let apiKey = String(body.api_key || '').trim();
  const kind = body.kind === 'stt' ? 'stt' : 'llm';

  if (!apiKey || isMaskedSecret(apiKey)) {
    const saved = await readUserSettings(storage, sess.username);
    apiKey = kind === 'stt' ? saved.ai?.stt_api_key : saved.ai?.llm_api_key;
  }
  try {
    const res = await discoverOpenAiModels(baseUrl, apiKey);
    return jsonResponse(res);
  } catch (e) {
    return errorResponse('识别模型失败：' + e.message, 502);
  }
}

async function handleTestEmail(request, env, storage, sess) {
  const body = await request.json().catch(() => ({}));
  const userSettings = await readUserSettings(storage, sess.username);

  let smtpCfg = null;
  if (body.smtp && (sess.permissions.can_custom_smtp || sess.role === 'admin')) {
    const host = String(body.smtp.host || '').trim();
    const user = String(body.smtp.user || '').trim();
    let pass = String(body.smtp.pass || '').trim();
    if (!pass || isMaskedSecret(pass)) pass = userSettings.smtp?.pass || '';
    if (host && user && pass) {
      smtpCfg = {
        host,
        port: parseInt(body.smtp.port || '465', 10) || 465,
        secure: body.smtp.secure || 'ssl',
        user,
        pass,
        from: String(body.smtp.from || user).trim(),
        from_name: String(body.smtp.from_name || 'Bilibili AI Summary').trim(),
        to: String(body.smtp.to || body.to || userSettings.smtp?.to || '').trim(),
      };
    }
  }
  if (!smtpCfg) {
    smtpCfg = resolveSmtpRuntime(userSettings, sess.permissions, env);
  }
  if (!smtpCfg) return errorResponse('请先完整填写 SMTP 服务器、账号、授权码及收件人', 400);

  const toAddr = String(body.to || smtpCfg.to || '').trim();
  if (!toAddr) return errorResponse('请填写测试收件人邮箱', 400);

  try {
    const res = await sendSmtpEmail(smtpCfg, {
      to: toAddr,
      subject: '[Bilibili AI Summary] SMTP 邮件连通性测试',
      html: buildSummaryEmailHtml({
        title: 'SMTP 邮件推送测试成功',
        owner: sess.display_name || sess.username,
        duration: '00:01',
        bvid: 'BV1xx411c7mD',
        pic: '',
        summaryHtml: '<p>恭喜！您的 Cloudflare Worker 原生 SMTP 邮件通道配置成功，后续视频摘要与定时日报将通过此邮箱自动投递。</p>',
      }),
    });
    return jsonResponse({ ok: true, to: res.to, messageId: res.messageId });
  } catch (e) {
    return errorResponse('发送测试邮件失败：' + e.message, 502);
  }
}

// ─── Monitor Config, UP Lookup, Feed & Archive (Per-User Isolated) ───
async function handleGetMonitorConfig(storage, sess) {
  const config = await readUserMonitorConfig(storage, sess.username);
  return jsonResponse({ ok: true, config });
}

async function handleSaveMonitorConfig(request, storage, sess) {
  const body = await request.json().catch(() => ({}));
  const prev = await readUserMonitorConfig(storage, sess.username);

  const validStyles = ['editorial', 'minimal', 'bilibili', 'compact'];
  const emailStyle = validStyles.includes(body.email_style) ? body.email_style : (prev.email_style || 'editorial');
  const scheduleMode = ['times', 'every_6h', 'every_12h', 'custom'].includes(body.schedule_mode) ? body.schedule_mode : 'times';
  const timesCst = Array.isArray(body.times_cst)
    ? body.times_cst.map(s => String(s || '').trim()).filter(s => /^\d{1,2}:\d{2}$/.test(s))
    : prev.times_cst;

  let upList = [];
  if (Array.isArray(body.up_list)) {
    const seen = new Set();
    for (const item of body.up_list) {
      const mid = parseInt(typeof item === 'object' ? item.mid : item, 10);
      if (Number.isFinite(mid) && mid > 0 && !seen.has(mid)) {
        seen.add(mid);
        const rawFace = (typeof item === 'object' && item.face) ? String(item.face).trim() : '';
        upList.push({
          mid,
          name: typeof item === 'object' && item.name ? String(item.name).slice(0, 60) : String(mid),
          face: rawFace.replace(/^http:\/\//, 'https://').slice(0, 240),
        });
      }
    }
  } else {
    upList = prev.up_list || [];
  }

  const maxUps = sess.permissions?.max_ups || 0;
  if (maxUps > 0 && upList.length > maxUps) {
    return errorResponse(`当前账号最多允许监控 ${maxUps} 位 UP 主`, 403);
  }

  const cronUtc = cstTimesToUtcCron(timesCst, scheduleMode, body.cron_utc);
  const newConfig = {
    enabled: body.enabled !== undefined ? Boolean(body.enabled) : Boolean(prev.enabled),
    schedule_mode: scheduleMode,
    times_cst: timesCst.length > 0 ? timesCst : ['08:00', '20:00'],
    cron_utc: cronUtc,
    up_list: upList, // Fixed: allows empty [] when user removes all UPs!
    email_style: emailStyle,
    merge_emails: body.merge_emails !== undefined ? Boolean(body.merge_emails) : true,
    smtp_to: String(body.smtp_to ?? prev.smtp_to ?? '').trim().slice(0, 120),
    check_window_hours: Math.max(6, Math.min(720, parseInt(body.check_window_hours || '72', 10) || 72)),
    max_videos_per_run: Math.max(1, Math.min(20, parseInt(body.max_videos_per_run || '5', 10) || 5)),
    updated_at: nowISO(),
    updated_by: sess.username,
  };

  if (storage.isConfigured) {
    await storage.putJson(userKey(sess.username, 'monitor.json'), newConfig);
    // Prune removed UPs from this user's monitor_archive so removed UPs never leak back!
    const activeMids = new Set(upList.map(u => Number(u.mid)));
    const archive = await readUserMonitorArchive(storage, sess.username);
    const pruned = archive.filter(v => activeMids.has(Number(v.mid)));
    if (pruned.length !== archive.length) {
      await storage.putJson(userKey(sess.username, 'monitor_archive.json'), { videos: pruned, updated_at: nowISO() });
    }
  }

  return jsonResponse({ ok: true, config: newConfig });
}

async function handleUpLookup(request, env) {
  const q = (new URL(request.url).searchParams.get('q') || '').trim();
  const match = q.match(/(?:space\.bilibili\.com\/|^)(\d{1,15})/);
  if (!match) return errorResponse('请输入有效的 UP 主 UID 或主页链接（如 space.bilibili.com/346563107）', 400);
  const mid = match[1];

  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  try {
    const r = await fetch(`${proxyBase}/api/bili-card?mid=${mid}`, { signal: AbortSignal.timeout(6000) });
    const d = await r.json();
    if (d.ok) {
      return jsonResponse({
        ok: true,
        mid: Number(mid),
        name: d.name || mid,
        face: (d.face || '').replace(/^http:\/\//, 'https://'),
        fans: d.fans || 0,
      });
    }
    return jsonResponse({ ok: true, mid: Number(mid), name: mid, face: '', note: '未查到昵称，已按 UID 添加' });
  } catch {
    return jsonResponse({ ok: true, mid: Number(mid), name: mid, face: '', note: '昵称解析超时，已按 UID 添加' });
  }
}

async function fetchBiliUpPage(proxyBase, mid, pn, ps) {
  const url = `${proxyBase}/api/bili-up?mid=${mid}&pn=${pn}&ps=${ps}`;
  const delays = [400, 900];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (r.ok) {
        const d = await r.json();
        if (d && (d.code === 0 || Array.isArray(d?.data?.list?.vlist))) return d;
      }
    } catch {}
    if (attempt < delays.length) await new Promise(res => setTimeout(res, delays[attempt]));
  }
  return null;
}

async function handleGetUpVideos(request, env, ctx, storage, sess) {
  const reqUrl = new URL(request.url);
  const midParam = (reqUrl.searchParams.get('mid') || '').trim();
  const midsParam = (reqUrl.searchParams.get('mids') || '').trim();
  const pn = Math.max(1, Math.min(parseInt(reqUrl.searchParams.get('pn') || '1', 10) || 1, 50));
  const ps = Math.max(4, Math.min(parseInt(reqUrl.searchParams.get('ps') || '20', 10) || 20, 30));
  const forceRefresh = reqUrl.searchParams.get('refresh') === '1';

  const cfg = await readUserMonitorConfig(storage, sess.username);
  const activeMidsSig = (cfg.up_list || []).map(u => Number(u.mid)).sort((a, b) => a - b).join(',');

  // Include username + activeMidsSig in Edge Cache key so removed UPs never bleed into 'all'!
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKeyUrl = new URL(reqUrl.origin + '/__cache/up-videos-v3');
  cacheKeyUrl.searchParams.set('u', sess.username);
  cacheKeyUrl.searchParams.set('mid', midParam);
  cacheKeyUrl.searchParams.set('sig', activeMidsSig);
  if (midsParam) cacheKeyUrl.searchParams.set('mids', midsParam);
  cacheKeyUrl.searchParams.set('pn', String(pn));
  cacheKeyUrl.searchParams.set('ps', String(ps));
  const cacheReq = new Request(cacheKeyUrl.toString(), { method: 'GET' });

  if (cache && !forceRefresh) {
    const hit = await cache.match(cacheReq);
    if (hit) {
      const cloned = new Response(hit.body, hit);
      cloned.headers.set('X-Feed-Cache', 'HIT');
      return cloned;
    }
  }

  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  const upMetaMap = new Map((cfg.up_list || []).map(u => [Number(u.mid), u]));
  const archive = await readUserMonitorArchive(storage, sess.username);
  const summaryMap = new Map();
  archive.forEach(v => { if (v && v.bvid) summaryMap.set(v.bvid, v); });

  const mapVlist = (vlist, midNum) => {
    const meta = upMetaMap.get(midNum) || {};
    return (vlist || []).map(v => {
      const arch = summaryMap.get(v.bvid);
      const rawPic = (v.pic || '').replace(/^http:\/\//, 'https://');
      return {
        bvid: v.bvid,
        mid: midNum,
        author: v.author || meta.name || String(midNum),
        face: (meta.face || '').replace(/^http:\/\//, 'https://'),
        title: v.title || v.bvid,
        description: v.description || '',
        duration: v.length || '',
        created: v.created || 0,
        play: v.play || 0,
        danmaku: v.video_review || 0,
        pic: rawPic,
        url: `https://www.bilibili.com/video/${v.bvid}`,
        summary: arch ? arch.summary : '',
        archived: Boolean(arch && arch.summary),
      };
    });
  };

  const respondCached = (payload) => {
    const resp = new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
        'X-Feed-Cache': 'MISS',
      },
    });
    if (cache && ctx && payload.ok && Array.isArray(payload.videos) && payload.videos.length > 0) {
      ctx.waitUntil(cache.put(cacheReq, resp.clone()));
    }
    return resp;
  };

  if (midParam === 'all' || midParam === 'group') {
    let ups = (cfg.up_list || []).slice(0, 15);
    if (midsParam) {
      const allow = new Set(midsParam.split(',').map(s => Number(s.trim())).filter(n => n > 0));
      ups = ups.filter(u => allow.has(Number(u.mid)));
    }
    if (!ups.length) {
      return respondCached({ ok: true, mid: midParam, pn, ps, total: 0, has_more: false, videos: [], cached_at: nowISO() });
    }
    const perUp = ups.length <= 2 ? 12 : (ups.length <= 5 ? 8 : 6);
    const allVids = [];
    let anyMore = false;
    let totalCount = 0;

    for (let i = 0; i < ups.length; i += 3) {
      const batch = ups.slice(i, i + 3);
      const batchRes = await Promise.all(
        batch.map(async u => {
          const d = await fetchBiliUpPage(proxyBase, Number(u.mid), pn, perUp);
          const vlist = d?.data?.list?.vlist || [];
          const cnt = Number(d?.data?.page?.count || 0);
          return { mid: Number(u.mid), items: mapVlist(vlist, Number(u.mid)), cnt };
        })
      );
      batchRes.forEach(r => {
        totalCount += r.cnt;
        if (r.items.length > 0 && (r.cnt > pn * perUp || (r.cnt === 0 && r.items.length >= perUp))) anyMore = true;
        allVids.push(...r.items);
      });
      if (i + 3 < ups.length) await new Promise(res => setTimeout(res, 90));
    }

    const seen = new Set();
    const merged = allVids
      .filter(v => { if (!v.bvid || seen.has(v.bvid)) return false; seen.add(v.bvid); return true; })
      .sort((a, b) => (b.created || 0) - (a.created || 0));

    return respondCached({ ok: true, mid: midParam, pn, ps: perUp, total: totalCount, has_more: anyMore, videos: merged, cached_at: nowISO() });
  }

  if (!/^\d+$/.test(midParam)) return errorResponse('无效的 UP 主 UID', 400);
  const midNum = Number(midParam);

  try {
    const d = await fetchBiliUpPage(proxyBase, midNum, pn, ps);
    if (!d) throw new Error('代理暂不可用，请稍后重试');
    const items = mapVlist(d?.data?.list?.vlist || [], midNum);
    const total = Number(d?.data?.page?.count || 0);
    const hasMore = items.length > 0 && (total > 0 ? (pn * ps) < total : items.length >= ps);
    return respondCached({ ok: true, mid: midNum, pn, ps, total, has_more: hasMore, videos: items, code: d.code, cached_at: nowISO() });
  } catch (e) {
    const fallback = pn === 1 ? archive.filter(v => Number(v.mid) === midNum) : [];
    return jsonResponse({ ok: true, mid: midNum, pn, ps, total: fallback.length, has_more: false, videos: fallback, warning: '实时列表拉取失败: ' + e.message });
  }
}

async function handleGetMonitorArchive(request, storage, sess) {
  const midFilter = parseInt(new URL(request.url).searchParams.get('mid') || '0', 10);
  const cfg = await readUserMonitorConfig(storage, sess.username);
  const activeMids = new Set((cfg.up_list || []).map(u => Number(u.mid)));
  let videos = (await readUserMonitorArchive(storage, sess.username)).filter(v => activeMids.has(Number(v.mid)));
  if (midFilter) videos = videos.filter(v => Number(v.mid) === midFilter);
  return jsonResponse({ ok: true, videos });
}

// ─── Native Monitor Check Runner (Pure Cloudflare, zero GitHub required) ───
async function runUserMonitorCheck(storage, env, username, perms) {
  const cfg = await readUserMonitorConfig(storage, username);
  if (!cfg.up_list || cfg.up_list.length === 0) return { processed: 0 };

  const userSettings = await readUserSettings(storage, username);
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  const archive = await readUserMonitorArchive(storage, username);
  const seenBvids = new Set(archive.map(v => v.bvid));
  const cutoffSec = Math.floor(Date.now() / 1000) - (cfg.check_window_hours || 72) * 3600;
  const maxRun = Math.min(cfg.max_videos_per_run || 5, 6);

  const candidates = [];
  for (const up of cfg.up_list.slice(0, 12)) {
    const d = await fetchBiliUpPage(proxyBase, Number(up.mid), 1, 5);
    const vlist = d?.data?.list?.vlist || [];
    for (const v of vlist) {
      if (!v.bvid || seenBvids.has(v.bvid)) continue;
      if ((v.created || 0) < cutoffSec) continue;
      candidates.push({
        bvid: v.bvid,
        mid: Number(up.mid),
        up_name: v.author || up.name || String(up.mid),
        title: v.title || v.bvid,
        duration: v.length || '',
        pic: String(v.pic || '').replace(/^http:\/\//, 'https://'),
        created: v.created || 0,
      });
    }
  }

  candidates.sort((a, b) => b.created - a.created);
  const batch = candidates.slice(0, maxRun);
  const completed = [];

  for (const item of batch) {
    const job = {
      id: uuid(),
      bvid: item.bvid,
      p: 1,
      url: item.bvid,
      status: 'pending',
      created_at: nowISO(),
      updated_at: nowISO(),
      summary: null,
      title: item.title,
      owner: item.up_name,
      duration: item.duration,
      pic: item.pic,
      error: '',
      email_style: cfg.email_style || 'editorial',
      send_email: !cfg.merge_emails,
    };
    const res = await runNativeCloudflarePipeline({
      storage,
      env,
      username,
      job,
      userSettings,
      perms,
      customEmail: cfg.smtp_to || '',
    });
    if (res.status === 'completed') {
      completed.push({ ...item, summary: res.summary });
    }
  }

  if (completed.length > 0) {
    const byBvid = new Map(archive.map(v => [v.bvid, v]));
    for (const c of completed) {
      byBvid.set(c.bvid, {
        bvid: c.bvid,
        mid: c.mid,
        up_name: c.up_name,
        title: c.title,
        summary: c.summary,
        duration: c.duration,
        url: `https://www.bilibili.com/video/${c.bvid}`,
        created: c.created,
        archived_at: nowISO(),
      });
    }
    const merged = Array.from(byBvid.values()).sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 150);
    await storage.putJson(userKey(username, 'monitor_archive.json'), { videos: merged, updated_at: nowISO() });

    if (cfg.merge_emails) {
      const smtpRuntime = resolveSmtpRuntime(userSettings, perms, env);
      const toAddr = cfg.smtp_to || smtpRuntime?.to || '';
      if (smtpRuntime && toAddr) {
        const digestBody = completed.map((c, idx) =>
          `<div style="margin-bottom:24px;padding-bottom:18px;border-bottom:1px solid #e5e7eb">
            <h2 style="margin:0 0 6px;font-size:17px">#${idx + 1} ${c.title}</h2>
            <div style="font-size:12.5px;color:#6b7280;margin-bottom:10px">UP主：${c.up_name} · ${c.bvid} · <a href="https://www.bilibili.com/video/${c.bvid}">在B站观看</a></div>
            <div style="white-space:pre-wrap;font-size:14px;line-height:1.7">${c.summary}</div>
          </div>`
        ).join('');
        try {
          await sendSmtpEmail(smtpRuntime, {
            to: toAddr,
            subject: `[B站监控日报] 新增 ${completed.length} 个视频 AI 摘要`,
            html: buildSummaryEmailHtml({
              title: `B站 UP 主监控日报（共 ${completed.length} 条）`,
              owner: '定时监控汇总',
              duration: '',
              bvid: completed[0].bvid,
              pic: completed[0].pic,
              summaryHtml: digestBody,
              style: cfg.email_style || 'editorial',
            }),
          });
        } catch (e) {
          console.error('Digest SMTP error:', e.message);
        }
      }
    }
  }
  return { processed: completed.length };
}

// ─── Library, History & Jobs (Per-User Isolated) ───
async function handleGetLibrary(storage, sess) {
  const lib = await readUserLibrary(storage, sess.username);
  return jsonResponse({ ok: true, library: lib });
}

async function handleSaveLibrary(request, storage, sess) {
  if (!storage.isConfigured) return errorResponse('存储后端未配置', 503);
  const body = await request.json().catch(() => ({}));
  const clean = sanitizeLibrary(body.library || body);
  clean.updated_at = nowISO();
  await storage.putJson(userKey(sess.username, 'library.json'), clean);
  return jsonResponse({ ok: true, library: clean });
}

async function handleGetHistory(storage, sess) {
  if (!storage.isConfigured) return jsonResponse({ jobs: [], updated_at: null });
  const data = await storage.getJson(userKey(sess.username, 'history.json'), { jobs: [], updated_at: null });
  return jsonResponse(data);
}

async function handlePostHistory(request, storage, sess) {
  if (!storage.isConfigured) return errorResponse('存储后端未配置', 503);
  const body = await request.json().catch(() => ({}));
  const jobs = Array.isArray(body.jobs) ? body.jobs : [];
  const trimmed = jobs.slice(0, 100);
  await storage.putJson(userKey(sess.username, 'history.json'), { jobs: trimmed, updated_at: nowISO() });
  return jsonResponse({ ok: true, count: trimmed.length });
}

async function handleDeleteHistory(storage, sess) {
  if (!storage.isConfigured) return errorResponse('存储后端未配置', 503);
  await storage.delete(userKey(sess.username, 'history.json'));
  return jsonResponse({ ok: true });
}

async function handleSubmit(request, env, ctx, storage, sess) {
  const body = await request.json().catch(() => ({}));
  const url = body.url;
  const summary_template = body.summary_template || '';
  const custom_email = body.email || '';
  const email_style = body.email_style || 'editorial';
  const send_email = body.send_email === false ? false : true;
  if (!url || typeof url !== 'string') return errorResponse('请提供 B站视频 URL 或 BV 号');

  let bvid = url.trim();
  const bvMatch = bvid.match(/BV[a-zA-Z0-9]{8,12}/);
  if (bvMatch) bvid = bvMatch[0];
  else {
    const urlM = bvid.match(/bilibili\.com\/video\/([A-Za-z0-9]+)/i);
    if (urlM) bvid = urlM[1];
  }
  if (!/^BV[a-zA-Z0-9]{8,12}$/.test(bvid)) {
    return errorResponse('无法解析视频 ID，请输入 B站视频链接或 BV 号');
  }

  const pNum = Math.max(1, parseInt(body.p || '1', 10) || 1);
  let title = String(body.title || '').trim();
  let owner = String(body.owner || '').trim();
  let duration = String(body.duration || '').trim();
  let pic = String(body.pic || '').trim().replace(/^http:\/\//, 'https://');

  const jobId = uuid();
  const job = {
    id: jobId,
    bvid,
    p: pNum,
    url: bvid,
    status: 'pending',
    stage: 'downloading',
    created_at: nowISO(),
    updated_at: nowISO(),
    summary: null,
    title: title || bvid,
    owner,
    duration,
    pic,
    error: '',
    email_style,
    send_email,
  };

  if (storage.isConfigured) {
    await storage.putJson(userKey(sess.username, `pending/${jobId}.json`), job).catch(() => {});
  }

  const userSettings = await readUserSettings(storage, sess.username);
  // Execute natively inside Cloudflare Workers (no GitHub Actions required!)
  ctx.waitUntil(
    runNativeCloudflarePipeline({
      storage,
      env,
      username: sess.username,
      job: { ...job },
      userSettings,
      perms: sess.permissions,
      summaryTemplate: summary_template,
      customEmail: custom_email,
    })
  );

  return jsonResponse({ job_id: jobId, bvid, title: job.title, owner, duration, pic, status: 'pending' }, 201);
}

async function handleListJobs(request, storage, sess) {
  if (!storage.isConfigured) return jsonResponse({ jobs: [], total: 0 });
  const url = new URL(request.url);
  const status = url.searchParams.get('status') || '';
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 100);
  const prefix = userKey(sess.username, '');
  const [pendItems, resItems] = await Promise.all([
    storage.listJson(prefix + 'pending/', limit),
    storage.listJson(prefix + 'results/', limit),
  ]);
  const jobs = [];
  for (const item of [...pendItems, ...resItems]) {
    const j = item.value;
    if (!j || !j.id) continue;
    if (status && j.status !== status) continue;
    jobs.push(j);
  }
  jobs.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return jsonResponse({ jobs: jobs.slice(0, limit), total: jobs.length });
}

function stageToSteps(stage, status) {
  const steps = [
    { name: '任务创建', done: true, active: false },
    { name: '下载音频', done: false, active: false },
    { name: '语音转录', done: false, active: false },
    { name: 'AI 总结', done: false, active: false },
  ];
  if (status === 'completed') {
    steps.forEach(s => { s.done = true; s.active = false; });
    return steps;
  }
  if (stage === 'summarizing') {
    steps[1].done = true;
    steps[2].done = true;
    steps[3].active = true;
  } else if (stage === 'transcribing') {
    steps[1].done = true;
    steps[2].active = true;
  } else {
    steps[1].active = true;
  }
  return steps;
}

async function handleGetJob(storage, sess, jobId) {
  if (!storage.isConfigured) return errorResponse('存储后端未配置', 503);
  let job = await storage.getJson(userKey(sess.username, `pending/${jobId}.json`), null);
  if (!job) job = await storage.getJson(userKey(sess.username, `results/${jobId}.json`), null);
  if (!job) return errorResponse('任务不存在', 404);
  if (job.status !== 'completed' && job.status !== 'failed') {
    job.gh_steps = stageToSteps(job.stage || 'downloading', job.status);
  }
  return jsonResponse(job);
}

async function handleDeleteJob(storage, sess, jobId) {
  if (!storage.isConfigured) return jsonResponse({ deleted: true, job_id: jobId });
  await storage.delete(userKey(sess.username, `pending/${jobId}.json`));
  await storage.delete(userKey(sess.username, `results/${jobId}.json`));
  return jsonResponse({ deleted: true, job_id: jobId });
}

// ─── AI Re-Summarize, Video Chat, Cross-Video Synthesis (Per-User AI Runtime) ───
const RESUMMARIZE_PROMPTS = {
  daily: {
    sys: `你是一个专业的视频内容分析师。根据视频转录文本生成高可读性日报简报，严格按以下 Markdown 结构输出：\n\n**核心主题**\n用 1-2 句话直接点明视频核心议题与结论。\n\n**要点提炼**\n用编号列表列出 4-6 个关键信息点，每条采用「**关键词/小标题**：精炼阐述（1-2句话）」格式。\n\n**总结**\n用 2-3 句话凝练视频背后的核心视角与价值。`,
  },
  notes: {
    sys: `你是一个专业知识整理专家。请将视频转录整理为结构化深度笔记，包含：\n**核心主题**（一句话概括）\n**要点提炼**（6-8条带「**主题词**：详细论点+具体案例或数据」的编号条目）\n**总结**（可落地的实践建议与思考延伸）`,
  },
  quotes: {
    sys: `你是内容策展编辑。请提炼视频中最有洞察力的观点与金句，使用以下结构：\n**核心主题**（视频最核心的一句洞察）\n**要点提炼**（5-7条编号观点，格式为「**金句/观点**：结合上下文的简明解读」）\n**总结**（适合转发分享的一段精华推荐语）`,
  },
  flashcards: {
    sys: `你是高效学习教练。请把视频核心知识改写为「问答记忆卡片」，使用以下结构：\n**核心主题**（本视频最值得掌握的核心概念）\n**要点提炼**（5-6组编号问答，格式为「**问：核心问题？** 答：精准简洁的答案」）\n**总结**（一句话复习口诀或记忆框架）`,
  },
};

function smartTrimText(text, maxChars = 9000) {
  const s = String(text || '');
  if (s.length <= maxChars) return { text: s, trimmed: false };
  const head = Math.floor(maxChars * 0.40);
  const mid = Math.floor(maxChars * 0.28);
  const tail = maxChars - head - mid;
  const midStart = Math.max(head, Math.floor((s.length - mid) / 2));
  return {
    text: s.slice(0, head) + '\n\n[...中段部分内容已省略...]\n\n' + s.slice(midStart, midStart + mid) + '\n\n[...后段部分内容已省略...]\n\n' + s.slice(-tail),
    trimmed: true,
  };
}

async function handleResummarize(request, env, storage, sess) {
  const body = await request.json().catch(() => ({}));
  const transcript = String(body.transcript || '').trim();
  const title = String(body.title || '').trim();
  const style = RESUMMARIZE_PROMPTS[body.style] ? body.style : 'daily';
  const jobId = String(body.job_id || '').trim();

  if (transcript.length < 30) return errorResponse('当前任务缺少足够长度的转录文本，无法直接重生成', 400);

  const userSettings = await readUserSettings(storage, sess.username);
  const aiRuntime = resolveAiRuntime(userSettings, sess.permissions, env);
  const t0 = Date.now();
  const { text: trimmed, trimmed: wasTrimmed } = smartTrimText(transcript, 4500);
  const note = wasTrimmed ? '\n\n[注：原视频较长，已按开篇/中段/结尾采样精简]' : '';

  try {
    const content = await callOpenAiChat(aiRuntime, [
      { role: 'system', content: RESUMMARIZE_PROMPTS[style].sys },
      { role: 'user', content: `视频标题：${title || '未命名视频'}\n\n转录内容：\n---\n${trimmed}\n---${note}` },
    ], 1100);
    const elapsed = Number(((Date.now() - t0) / 1000).toFixed(1));

    if (jobId && storage.isConfigured) {
      const rKey = userKey(sess.username, `results/${jobId}.json`);
      const rec = await storage.getJson(rKey, null);
      if (rec) {
        rec.summaries = { ...(rec.summaries || {}), [style]: content };
        rec.summary = content;
        rec.summary_style = style;
        rec.updated_at = nowISO();
        await storage.putJson(rKey, rec);
      }
    }
    return jsonResponse({ ok: true, summary: content, model: aiRuntime.llmModel, style, elapsed });
  } catch (e) {
    return errorResponse('AI 重生成失败：' + e.message, 502);
  }
}

async function handleSynthesize(request, env, storage, sess) {
  if (!sess.permissions.can_batch_summarize && sess.role !== 'admin') {
    return errorResponse('管理员未开启您的跨视频综述权限', 403);
  }
  const body = await request.json().catch(() => ({}));
  const items = Array.isArray(body.items) ? body.items.slice(0, 6) : [];
  const topic = String(body.topic || '').trim();
  if (items.length < 2) return errorResponse('请至少选择 2 条已完成摘要的视频进行主题综述', 400);

  const userSettings = await readUserSettings(storage, sess.username);
  const aiRuntime = resolveAiRuntime(userSettings, sess.permissions, env);
  const blocks = items.map((it, i) => `【视频 ${i + 1}】${it.title || it.bvid}（UP主：${it.owner || '未知'}）\n${String(it.summary || '').slice(0, 1400)}`).join('\n\n---\n\n');
  const sys = `你是一个资深知识策展人与研究分析师。请综合用户提供的多条视频摘要，提炼出一份跨视频的深度主题综述，严格使用以下 Markdown 结构：\n\n**跨视频核心共识**\n用 2-3 句话总结这些视频共同指向的核心趋势或结论。\n\n**视角对比与关键洞察**\n用编号列表列出 4-6 条跨视频提炼的知识点或差异对比。\n\n**行动建议与延伸学习路线**\n给出 3 条可落地的实践建议。`;
  try {
    const content = await callOpenAiChat(aiRuntime, [
      { role: 'system', content: sys },
      { role: 'user', content: (topic ? `关注主题：${topic}\n\n` : '') + blocks },
    ], 1500);
    return jsonResponse({ ok: true, synthesis: content, model: aiRuntime.llmModel });
  } catch (e) {
    return errorResponse('跨视频综述生成失败：' + e.message, 502);
  }
}

async function handleVideoChat(request, env, storage, sess) {
  const body = await request.json().catch(() => ({}));
  const title = String(body.title || '').trim();
  const transcript = String(body.transcript || '').trim();
  const summary = String(body.summary || '').trim();
  const history = Array.isArray(body.messages) ? body.messages : [];
  if (!transcript && !summary) return errorResponse('当前视频暂无转录或摘要内容，无法对话', 400);
  if (history.length === 0) return errorResponse('请输入你要追问的问题', 400);

  const userSettings = await readUserSettings(storage, sess.username);
  const aiRuntime = resolveAiRuntime(userSettings, sess.permissions, env);
  const { text: ctxText } = smartTrimText(transcript || summary, 5500);
  const sysPrompt = `你是一位严谨的 B 站视频内容助手。请严格基于下面提供的视频标题、摘要与转录内容回答用户追问。若视频中未提及，请明确告知「视频中未提及该信息」。\n\n【视频标题】${title || '未知'}\n【已有摘要】\n${summary.slice(0, 1500)}\n\n【视频转录节选】\n${ctxText}`;
  const safeTurns = history.slice(-8).map(m => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content || '').slice(0, 1200),
  }));

  try {
    const content = await callOpenAiChat(aiRuntime, [{ role: 'system', content: sysPrompt }, ...safeTurns], 1200);
    return jsonResponse({ ok: true, reply: content, model: aiRuntime.llmModel });
  } catch (e) {
    return errorResponse('AI 追问失败：' + e.message, 502);
  }
}

// ─── Bilibili Public Proxy Endpoints ───
async function handleBiliCover(request, env, ctx) {
  const bvid = (new URL(request.url).searchParams.get('bvid') || '').trim();
  const bvMatch = bvid.match(/BV[a-zA-Z0-9]{8,12}/);
  if (!bvMatch) return errorResponse('无效的 BV 号', 400);
  const cleanBvid = bvMatch[0];
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  try {
    const ir = await fetch(`${proxyBase}/api/bili-info?bvid=${encodeURIComponent(cleanBvid)}`, { signal: AbortSignal.timeout(6000) });
    if (ir.ok) {
      const idata = await ir.json();
      const info = idata?.info;
      if (info && info.pic) {
        return jsonResponse({
          ok: true,
          bvid: cleanBvid,
          pic: String(info.pic).replace(/^http:\/\//, 'https://'),
          title: info.title || '',
          owner: info.owner?.name || '',
          duration: formatSecDuration(info.duration),
        });
      }
    }
  } catch {}
  return jsonResponse({ ok: false, bvid: cleanBvid, pic: '' });
}

async function handleBiliInfo(request, env) {
  const bvid = (new URL(request.url).searchParams.get('bvid') || '').trim();
  if (!/^BV[0-9A-Za-z]{6,}$/.test(bvid)) return errorResponse('无效 BV 号', 400);
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  try {
    const r = await fetch(`${proxyBase}/api/bili-info?bvid=${encodeURIComponent(bvid)}`, { signal: AbortSignal.timeout(6000) });
    return jsonResponse(await r.json());
  } catch (e) {
    return errorResponse('获取视频信息失败: ' + e.message, 502);
  }
}

async function handleBiliPreview(request, env) {
  const url = new URL(request.url);
  const bvid = (url.searchParams.get('bvid') || '').trim();
  const p = (url.searchParams.get('p') || '1').trim();
  if (!/^BV[0-9A-Za-z]{6,}$/.test(bvid)) return errorResponse('无效 BV 号', 400);
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  try {
    const r = await fetch(`${proxyBase}/api/bili-preview?bvid=${encodeURIComponent(bvid)}&p=${encodeURIComponent(p)}`, { signal: AbortSignal.timeout(7000) });
    return jsonResponse(await r.json());
  } catch (e) {
    return jsonResponse({ ok: false, bvid, error: e.message, video_urls: [] });
  }
}

async function handleBiliMedia(request) {
  const target = (new URL(request.url).searchParams.get('url') || '').trim();
  if (!target) return errorResponse('缺少 url', 400);
  let parsed;
  try { parsed = new URL(target); } catch { return errorResponse('非法 url', 400); }
  const host = parsed.hostname.toLowerCase();
  const allowed = host.endsWith('.bilivideo.com') || host.endsWith('.bilivideo.cn') || host.endsWith('.hdslb.com') || host.endsWith('.akamaized.net');
  if (!allowed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    return errorResponse('不允许的媒体源域名', 403);
  }
  const fwdHeaders = { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com' };
  const range = request.headers.get('Range');
  if (range) fwdHeaders['Range'] = range;
  try {
    const upstream = await fetch(parsed.toString(), { headers: fwdHeaders });
    const respHeaders = new Headers(CORS_HEADERS);
    for (const h of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Cache-Control']) {
      const val = upstream.headers.get(h);
      if (val) respHeaders.set(h, val);
    }
    if (!respHeaders.has('Content-Type')) respHeaders.set('Content-Type', 'video/mp4');
    if (!respHeaders.has('Accept-Ranges')) respHeaders.set('Accept-Ranges', 'bytes');
    return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
  } catch (e) {
    return errorResponse('媒体流代理失败: ' + e.message, 502);
  }
}

async function handleBiliFav(request, env) {
  const url = new URL(request.url);
  const fid = (url.searchParams.get('fid') || '').trim();
  const pn = (url.searchParams.get('pn') || '1').trim();
  if (!fid) return errorResponse('请提供收藏夹 ID 或链接', 400);
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  try {
    const r = await fetch(`${proxyBase}/api/bili-fav?fid=${encodeURIComponent(fid)}&pn=${encodeURIComponent(pn)}`, { signal: AbortSignal.timeout(8000) });
    return jsonResponse(await r.json());
  } catch (e) {
    return errorResponse('拉取 B 站收藏夹失败: ' + e.message, 502);
  }
}

async function handleBiliSearch(request, env) {
  const url = new URL(request.url);
  const kw = (url.searchParams.get('kw') || '').trim();
  const page = (url.searchParams.get('page') || '1').trim();
  if (!kw) return errorResponse('请输入搜索关键词', 400);
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  try {
    const r = await fetch(`${proxyBase}/api/bili-search?kw=${encodeURIComponent(kw)}&page=${encodeURIComponent(page)}`, { signal: AbortSignal.timeout(8000) });
    return jsonResponse(await r.json());
  } catch (e) {
    return errorResponse('搜索 B 站视频失败: ' + e.message, 502);
  }
}

// ─── Main Router & Scheduled Cron ───
export async function handleFetch(request, env, ctx, generateFrontendPage) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
  const url = new URL(request.url);
  const path = url.pathname;
  const storage = createStorage(env);

  try {
    if (path === '/favicon.svg' || path === '/favicon.ico') {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="18" fill="#FB7299"/><g fill="none" stroke="#fff" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round" transform="translate(8,8)"><rect x="6" y="12" width="36" height="26" rx="6"/><path d="M16 6l6 6M32 6l-6 6"/><path d="M18 24v4M30 24v4"/></g></svg>';
      return new Response(svg, { status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=604800' } });
    }
    if (path === '/' || path === '/index.html') return htmlResponse(generateFrontendPage());

    // Public auth endpoints
    if (path === '/api/auth/login' && request.method === 'POST') return await handleLogin(request, env, storage);
    if (path === '/api/auth/register' && request.method === 'POST') return await handleRegister(request, env, storage);
    if (path === '/api/auth/register-info' && request.method === 'GET') return await handleRegisterInfo(env, storage);
    if (path === '/api/auth/me' && request.method === 'GET') return await handleAuthMe(request, env, storage);
    if (path === '/api/auth/logout' && request.method === 'POST') return await handleLogout(request);

    // Public Bilibili media / preview helpers
    if (path === '/api/bili-info' && request.method === 'GET') return await handleBiliInfo(request, env);
    if (path === '/api/bili-preview' && request.method === 'GET') return await handleBiliPreview(request, env);
    if (path === '/api/bili-media' && request.method === 'GET') return await handleBiliMedia(request);
    if (path === '/api/bili-fav' && request.method === 'GET') return await handleBiliFav(request, env);
    if (path === '/api/bili-search' && request.method === 'GET') return await handleBiliSearch(request, env);
    if (path === '/api/bili-cover' && request.method === 'GET') return await handleBiliCover(request, env, ctx);

    // External Cron Trigger
    if (path === '/api/cron-trigger' && (request.method === 'POST' || request.method === 'GET')) {
      const secret = request.headers.get('X-Cron-Secret') || url.searchParams.get('secret') || '';
      if (!env.CRON_TRIGGER_SECRET || !safeEqual(secret, env.CRON_TRIGGER_SECRET)) {
        return errorResponse('Invalid cron secret', 401);
      }
      ctx.waitUntil(handleScheduled(null, env, ctx));
      return jsonResponse({ ok: true, triggered_at: nowISO() }, 202);
    }

    // All endpoints below require authenticated user session
    const sess = await verifySessionUser(request, env, storage);
    if (!sess) return errorResponse('请先登录账号', 401);

    if (path === '/api/auth/password' && request.method === 'POST') return await handleChangePassword(request, env, storage, sess);

    // User settings, AI model discovery, SMTP test
    if (path === '/api/user/settings' && request.method === 'GET') return await handleGetUserSettings(storage, sess);
    if (path === '/api/user/settings' && request.method === 'POST') return await handleSaveUserSettings(request, storage, sess);
    if (path === '/api/ai/models' && request.method === 'POST') return await handleDiscoverModels(request, storage, sess);
    if (path === '/api/email/test' && request.method === 'POST') return await handleTestEmail(request, env, storage, sess);

    // Admin management
    if (path === '/api/admin/users' && request.method === 'GET') return await handleAdminListUsers(storage, sess);
    if (path === '/api/admin/users' && request.method === 'POST') return await handleAdminUpsertUser(request, env, storage, sess);
    if (path.startsWith('/api/admin/users/') && request.method === 'DELETE') {
      return await handleAdminDeleteUser(env, storage, sess, decodeURIComponent(path.replace('/api/admin/users/', '')));
    }
    if (path === '/api/admin/auth-config' && request.method === 'POST') return await handleAdminSaveAuthConfig(request, storage, sess);

    // Per-user monitor, library, history & jobs
    if (path === '/api/monitor-config' && request.method === 'GET') return await handleGetMonitorConfig(storage, sess);
    if (path === '/api/monitor-config' && request.method === 'POST') return await handleSaveMonitorConfig(request, storage, sess);
    if (path === '/api/up-lookup' && request.method === 'GET') return await handleUpLookup(request, env);
    if (path === '/api/up-videos' && request.method === 'GET') return await handleGetUpVideos(request, env, ctx, storage, sess);
    if (path === '/api/monitor-archive' && request.method === 'GET') return await handleGetMonitorArchive(request, storage, sess);
    if (path === '/api/monitor-run' && request.method === 'POST') {
      if (!sess.permissions.can_schedule_cron && sess.role !== 'admin') {
        return errorResponse('管理员未开启您的定时巡检权限', 403);
      }
      ctx.waitUntil(runUserMonitorCheck(storage, env, sess.username, sess.permissions));
      return jsonResponse({ ok: true, message: '已启动 Cloudflare 云端巡检，稍后将自动汇总新视频' }, 202);
    }

    if (path === '/api/library' && request.method === 'GET') return await handleGetLibrary(storage, sess);
    if (path === '/api/library' && request.method === 'POST') return await handleSaveLibrary(request, storage, sess);
    if (path === '/api/history' && request.method === 'GET') return await handleGetHistory(storage, sess);
    if (path === '/api/history' && request.method === 'POST') return await handlePostHistory(request, storage, sess);
    if (path === '/api/history' && request.method === 'DELETE') return await handleDeleteHistory(storage, sess);
    if (path === '/api/submit' && request.method === 'POST') return await handleSubmit(request, env, ctx, storage, sess);
    if (path === '/api/jobs' && request.method === 'GET') return await handleListJobs(request, storage, sess);
    if (path.startsWith('/api/jobs/') && request.method === 'GET') return await handleGetJob(storage, sess, path.replace('/api/jobs/', ''));
    if (path.startsWith('/api/jobs/') && request.method === 'DELETE') return await handleDeleteJob(storage, sess, path.replace('/api/jobs/', ''));
    if (path === '/api/resummarize' && request.method === 'POST') return await handleResummarize(request, env, storage, sess);
    if (path === '/api/chat' && request.method === 'POST') return await handleVideoChat(request, env, storage, sess);
    if (path === '/api/synthesize' && request.method === 'POST') return await handleSynthesize(request, env, storage, sess);

    if (path === '/api/stats' && request.method === 'GET') {
      const prefix = userKey(sess.username, '');
      const [pend, res] = await Promise.all([
        storage.listKeys(prefix + 'pending/', 100),
        storage.listKeys(prefix + 'results/', 200),
      ]);
      return jsonResponse({
        mode: storage.driver,
        storage_driver: storage.driver,
        pending_jobs: pend.length,
        completed_jobs: res.length,
        max_results: MAX_RESULTS,
      });
    }

    return errorResponse('Not Found', 404);
  } catch (err) {
    console.error('Worker error:', err);
    return errorResponse('Internal Server Error: ' + err.message, 500);
  }
}

export async function handleScheduled(event, env, ctx) {
  const storage = createStorage(env);
  if (!storage.isConfigured) return;

  const usersMap = await readUsersMap(storage);
  const nowUtcHour = new Date().getUTCHours();
  const activeUsers = Object.values(usersMap).filter(u => u && u.status === 'active');

  for (const u of activeUsers) {
    const perms = sanitizePermissions(u.permissions, u.role === 'admin');
    if (!perms.can_schedule_cron && u.role !== 'admin') continue;
    const cfg = await readUserMonitorConfig(storage, u.username);
    if (!cfg.enabled || !cfg.up_list?.length) continue;

    // Check if current UTC hour matches user's cron_utc hour field
    const parts = String(cfg.cron_utc || '0 0,12 * * *').trim().split(/\s+/);
    const hourField = parts[1] || '*';
    let hourMatches = hourField === '*';
    if (!hourMatches && hourField.startsWith('*/')) {
      const step = parseInt(hourField.slice(2), 10) || 6;
      hourMatches = nowUtcHour % step === 0;
    } else if (!hourMatches) {
      const allowed = hourField.split(',').map(x => parseInt(x, 10));
      hourMatches = allowed.includes(nowUtcHour);
    }
    if (!hourMatches && event) continue;

    await runUserMonitorCheck(storage, env, u.username, perms).catch(e => {
      console.error(`Cron error for ${u.username}:`, e.message);
    });
  }
}
