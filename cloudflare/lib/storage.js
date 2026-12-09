/**
 * Unified Storage Adapter for Cloudflare Workers
 * Supports: Cloudflare D1 (env.DB), Shy DO SQLite (env.DOSQLITE_DB_ID), Turso libSQL HTTP (env.TURSO_DATABASE_URL), Cloudflare R2 (env.BILIBILI_BUCKET)
 */

let d1SchemaReady = false;
let tursoSchemaReady = false;

function createDoSqliteClient({ baseUrl = 'https://dosqlite.shyapi.de5.net', dbId, token, fetcher = fetch }) {
  let cachedOrigin = null;
  let routeExpiresAt = 0;

  async function resolveOrigin() {
    if (cachedOrigin && Date.now() < routeExpiresAt) return cachedOrigin;
    try {
      const r = await fetcher(`${baseUrl}/v1/route/${encodeURIComponent(dbId)}`);
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.ok && d.shard_url) {
        cachedOrigin = String(d.shard_url).replace(/\/+$/, '');
        routeExpiresAt = Date.now() + Number(d.cache_ttl || 600) * 1000;
        return cachedOrigin;
      }
    } catch {}
    cachedOrigin = baseUrl;
    routeExpiresAt = Date.now() + 60_000;
    return cachedOrigin;
  }

  async function request(action, payload) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const origin = await resolveOrigin();
      const res = await fetcher(`${origin}/v1/db/${encodeURIComponent(dbId)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DB-Token': token },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.moved_to) {
        cachedOrigin = String(data.moved_to).replace(/\/+$/, '');
        routeExpiresAt = Date.now() + 600_000;
        continue;
      }
      if (res.status === 503 && data.error === 'migrating_readonly' && attempt < 2) {
        await new Promise(r => setTimeout(r, Number(data.retry_after || 2) * 1000));
        continue;
      }
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `DO SQLite HTTP ${res.status}`);
      }
      return data;
    }
    throw new Error('DO SQLite request failed after migration retries');
  }

  return {
    prepare(sql) {
      let params = [];
      return {
        bind(...args) { params = args; return this; },
        all() { return request('query', { sql, params }); },
        run() { return request('query', { sql, params }); },
        async first(col) {
          const r = await request('query', { sql, params });
          const row = r.results?.[0] ?? null;
          return col && row ? row[col] : row;
        },
      };
    },
  };
}

export function sanitizeUsername(username) {
  return String(username || 'default')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '_')
    .slice(0, 48) || 'default';
}

export function userKey(username, subPath) {
  return `u/${sanitizeUsername(username)}/${String(subPath || '').replace(/^\/+/, '')}`;
}

function detectDriver(env) {
  const forced = String(env?.STORAGE_DRIVER || '').trim().toLowerCase();
  if (forced === 'dosqlite' && env?.DOSQLITE_DB_ID && env?.DOSQLITE_TOKEN) return 'dosqlite';
  if (forced === 'd1' && env?.DB) return 'd1';
  if (forced === 'turso' && env?.TURSO_DATABASE_URL) return 'turso';
  if (forced === 'r2' && env?.BILIBILI_BUCKET) return 'r2';

  if (env?.DOSQLITE_DB_ID && env?.DOSQLITE_TOKEN) return 'dosqlite';
  if (env?.DB) return 'd1';
  if (env?.TURSO_DATABASE_URL && env?.TURSO_AUTH_TOKEN) return 'turso';
  if (env?.BILIBILI_BUCKET) return 'r2';
  return 'none';
}

function tursoEndpoint(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.startsWith('libsql://')) return 'https://' + clean.slice('libsql://'.length) + '/v2/pipeline';
  if (clean.startsWith('https://') || clean.startsWith('http://')) {
    return clean.endsWith('/v2/pipeline') ? clean : clean + '/v2/pipeline';
  }
  return 'https://' + clean + '/v2/pipeline';
}

function encodeTursoArg(val) {
  if (val === null || val === undefined) return { type: 'null' };
  if (typeof val === 'number' && Number.isInteger(val)) return { type: 'integer', value: String(val) };
  if (typeof val === 'number') return { type: 'float', value: val };
  return { type: 'text', value: String(val) };
}

function decodeTursoRow(cols, row) {
  const obj = {};
  for (let i = 0; i < cols.length; i++) {
    const colName = cols[i]?.name || String(i);
    const cell = row[i];
    if (!cell || cell.type === 'null') obj[colName] = null;
    else if (cell.type === 'integer') obj[colName] = Number(cell.value);
    else if (cell.type === 'float') obj[colName] = Number(cell.value);
    else obj[colName] = cell.value ?? null;
  }
  return obj;
}

async function tursoExec(env, sql, args = []) {
  const url = tursoEndpoint(env.TURSO_DATABASE_URL);
  if (!url) throw new Error('TURSO_DATABASE_URL 未配置');
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(env.TURSO_AUTH_TOKEN ? { Authorization: `Bearer ${env.TURSO_AUTH_TOKEN}` } : {}),
    },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql, args: args.map(encodeTursoArg) } },
        { type: 'close' },
      ],
    }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Turso HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }
  const data = await res.json();
  const first = data?.results?.[0];
  if (first?.type === 'error') {
    throw new Error(`Turso SQL Error: ${first.error?.message || 'Unknown'}`);
  }
  const result = first?.response?.result;
  const cols = result?.cols || [];
  const rows = (result?.rows || []).map(r => decodeTursoRow(cols, r));
  return { rows };
}

export function createStorage(env) {
  const driver = detectDriver(env);
  const sqlDb = driver === 'dosqlite'
    ? createDoSqliteClient({
        baseUrl: (env.DOSQLITE_URL || 'https://dosqlite.shyapi.de5.net').replace(/\/+$/, ''),
        dbId: env.DOSQLITE_DB_ID,
        token: env.DOSQLITE_TOKEN,
        fetcher: env.DOSQLITE ? env.DOSQLITE.fetch.bind(env.DOSQLITE) : fetch,
      })
    : (driver === 'd1' ? env.DB : null);
  const isSqlCompat = driver === 'd1' || driver === 'dosqlite';

  async function ensureSchema() {
    if (isSqlCompat && !d1SchemaReady) {
      await sqlDb.prepare(
        'CREATE TABLE IF NOT EXISTS bilisum_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL)'
      ).run();
      d1SchemaReady = true;
    } else if (driver === 'turso' && !tursoSchemaReady) {
      await tursoExec(
        env,
        'CREATE TABLE IF NOT EXISTS bilisum_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL)'
      );
      tursoSchemaReady = true;
    }
  }

  async function getText(key) {
    if (driver === 'none') return null;
    if (driver === 'r2') {
      const obj = await env.BILIBILI_BUCKET.get(key);
      return obj ? await obj.text() : null;
    }
    await ensureSchema();
    if (isSqlCompat) {
      const row = await sqlDb.prepare('SELECT v FROM bilisum_kv WHERE k = ?').bind(key).first();
      return row ? row.v : null;
    }
    if (driver === 'turso') {
      const { rows } = await tursoExec(env, 'SELECT v FROM bilisum_kv WHERE k = ?', [key]);
      return rows.length ? rows[0].v : null;
    }
    return null;
  }

  async function getJson(key, fallback = null) {
    try {
      const txt = await getText(key);
      if (txt === null || txt === undefined) return fallback;
      return JSON.parse(txt);
    } catch {
      return fallback;
    }
  }

  async function putText(key, text, contentType = 'application/json') {
    if (driver === 'none') throw new Error('未配置存储后端 (D1 / DO SQLite / Turso / R2)');
    if (driver === 'r2') {
      await env.BILIBILI_BUCKET.put(key, text, { httpMetadata: { contentType } });
      return;
    }
    await ensureSchema();
    const now = new Date().toISOString();
    if (isSqlCompat) {
      await sqlDb.prepare(
        'INSERT INTO bilisum_kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at'
      ).bind(key, text, now).run();
      return;
    }
    if (driver === 'turso') {
      await tursoExec(
        env,
        'INSERT INTO bilisum_kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at',
        [key, text, now]
      );
    }
  }

  async function putJson(key, data) {
    return putText(key, JSON.stringify(data), 'application/json');
  }

  async function del(key) {
    if (driver === 'none') return;
    if (driver === 'r2') {
      await env.BILIBILI_BUCKET.delete(key);
      return;
    }
    await ensureSchema();
    if (isSqlCompat) {
      await sqlDb.prepare('DELETE FROM bilisum_kv WHERE k = ?').bind(key).run();
      return;
    }
    if (driver === 'turso') {
      await tursoExec(env, 'DELETE FROM bilisum_kv WHERE k = ?', [key]);
    }
  }

  async function listKeys(prefix = '', limit = 500) {
    if (driver === 'none') return [];
    if (driver === 'r2') {
      const keys = [];
      let cursor;
      do {
        const listed = await env.BILIBILI_BUCKET.list({ prefix, cursor, limit: Math.min(limit, 1000) });
        for (const o of listed.objects || []) {
          keys.push(o.key);
          if (keys.length >= limit) break;
        }
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor && keys.length < limit);
      return keys;
    }
    await ensureSchema();
    const start = String(prefix || '');
    const end = start + '\uffff';
    if (isSqlCompat) {
      const sql = start
        ? 'SELECT k FROM bilisum_kv WHERE k >= ? AND k < ? ORDER BY updated_at DESC LIMIT ?'
        : 'SELECT k FROM bilisum_kv ORDER BY updated_at DESC LIMIT ?';
      const stmt = start
        ? sqlDb.prepare(sql).bind(start, end, limit)
        : sqlDb.prepare(sql).bind(limit);
      const res = await stmt.all();
      return (res.results || []).map(r => r.k);
    }
    if (driver === 'turso') {
      const sql = start
        ? 'SELECT k FROM bilisum_kv WHERE k >= ? AND k < ? ORDER BY updated_at DESC LIMIT ?'
        : 'SELECT k FROM bilisum_kv ORDER BY updated_at DESC LIMIT ?';
      const args = start ? [start, end, limit] : [limit];
      const { rows } = await tursoExec(env, sql, args);
      return rows.map(r => r.k);
    }
    return [];
  }

  async function listJson(prefix = '', limit = 100) {
    if (driver === 'none') return [];
    if (isSqlCompat) {
      await ensureSchema();
      const start = String(prefix || '');
      const end = start + '\uffff';
      const sql = start
        ? 'SELECT k, v FROM bilisum_kv WHERE k >= ? AND k < ? ORDER BY updated_at DESC LIMIT ?'
        : 'SELECT k, v FROM bilisum_kv ORDER BY updated_at DESC LIMIT ?';
      const stmt = start
        ? sqlDb.prepare(sql).bind(start, end, limit)
        : sqlDb.prepare(sql).bind(limit);
      const res = await stmt.all();
      return (res.results || []).map(r => {
        try { return { key: r.k, value: JSON.parse(r.v) }; } catch { return null; }
      }).filter(Boolean);
    }
    if (driver === 'turso') {
      await ensureSchema();
      const start = String(prefix || '');
      const end = start + '\uffff';
      const sql = start
        ? 'SELECT k, v FROM bilisum_kv WHERE k >= ? AND k < ? ORDER BY updated_at DESC LIMIT ?'
        : 'SELECT k, v FROM bilisum_kv ORDER BY updated_at DESC LIMIT ?';
      const args = start ? [start, end, limit] : [limit];
      const { rows } = await tursoExec(env, sql, args);
      return rows.map(r => {
        try { return { key: r.k, value: JSON.parse(r.v) }; } catch { return null; }
      }).filter(Boolean);
    }
    const keys = await listKeys(prefix, limit);
    const out = await Promise.all(keys.map(async k => {
      const v = await getJson(k, null);
      return v !== null ? { key: k, value: v } : null;
    }));
    return out.filter(Boolean);
  }

  return {
    driver,
    isConfigured: driver !== 'none',
    ensureSchema,
    getText,
    getJson,
    putText,
    putJson,
    delete: del,
    listKeys,
    listJson,
  };
}
