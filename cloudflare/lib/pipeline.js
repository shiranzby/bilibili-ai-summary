/**
 * Pure Cloudflare Workers Video Summarization Pipeline
 * - Model discovery (OpenAI-compatible /models)
 * - Fast Bilibili subtitle extraction -> Audio download -> STT (/audio/transcriptions) -> LLM (/chat/completions)
 * - Native SMTP email delivery
 */
import { userKey } from './storage.js';
import { sendSmtpEmail, buildSummaryEmailHtml } from './smtp.js';

const BILI_PROXY_DEF = 'https://bilisum-bili-proxy.vercel.app';
const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_AUDIO_BYTES = 24 * 1024 * 1024; // 24 MB safe ceiling for Worker memory & STT limits

export const DEFAULT_USER_SETTINGS = {
  ai: {
    llm_base_url: 'https://api.siliconflow.cn/v1',
    llm_api_key: '',
    llm_model: 'Qwen/Qwen2.5-7B-Instruct',
    stt_base_url: 'https://api.siliconflow.cn/v1',
    stt_api_key: '',
    stt_model: 'FunAudioLLM/SenseVoiceSmall',
  },
  smtp: {
    host: '',
    port: 465,
    secure: 'ssl',
    user: '',
    pass: '',
    from: '',
    from_name: 'Bilibili AI Summary',
    to: '',
  },
};

export function maskSecret(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return s.slice(0, 4) + '****' + s.slice(-4);
}

export function isMaskedSecret(val) {
  const s = String(val || '').trim();
  return s === '__KEEP__' || s.includes('****');
}

export function sanitizeUserSettings(raw, existing = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const prev = existing && typeof existing === 'object' ? existing : DEFAULT_USER_SETTINGS;
  const aiSrc = src.ai && typeof src.ai === 'object' ? src.ai : {};
  const smtpSrc = src.smtp && typeof src.smtp === 'object' ? src.smtp : {};

  const keepOrSet = (val, prevVal) => {
    if (val === undefined) return prevVal || '';
    const s = String(val).trim();
    if (!s) return '';
    if (isMaskedSecret(s)) return prevVal || '';
    return s;
  };

  return {
    ai: {
      llm_base_url: String(aiSrc.llm_base_url ?? prev.ai?.llm_base_url ?? DEFAULT_USER_SETTINGS.ai.llm_base_url).trim().replace(/\/+$/, ''),
      llm_api_key: keepOrSet(aiSrc.llm_api_key, prev.ai?.llm_api_key),
      llm_model: String(aiSrc.llm_model ?? prev.ai?.llm_model ?? DEFAULT_USER_SETTINGS.ai.llm_model).trim(),
      stt_base_url: String(aiSrc.stt_base_url ?? prev.ai?.stt_base_url ?? DEFAULT_USER_SETTINGS.ai.stt_base_url).trim().replace(/\/+$/, ''),
      stt_api_key: keepOrSet(aiSrc.stt_api_key, prev.ai?.stt_api_key),
      stt_model: String(aiSrc.stt_model ?? prev.ai?.stt_model ?? DEFAULT_USER_SETTINGS.ai.stt_model).trim(),
    },
    smtp: {
      host: String(smtpSrc.host ?? prev.smtp?.host ?? '').trim(),
      port: Math.max(1, Math.min(parseInt(smtpSrc.port ?? prev.smtp?.port ?? 465, 10) || 465, 65535)),
      secure: ['ssl', 'starttls', 'none'].includes(String(smtpSrc.secure || prev.smtp?.secure || 'ssl').toLowerCase())
        ? String(smtpSrc.secure || prev.smtp?.secure || 'ssl').toLowerCase()
        : 'ssl',
      user: String(smtpSrc.user ?? prev.smtp?.user ?? '').trim(),
      pass: keepOrSet(smtpSrc.pass, prev.smtp?.pass),
      from: String(smtpSrc.from ?? prev.smtp?.from ?? '').trim(),
      from_name: String(smtpSrc.from_name ?? prev.smtp?.from_name ?? 'Bilibili AI Summary').trim().slice(0, 64),
      to: String(smtpSrc.to ?? prev.smtp?.to ?? '').trim(),
    },
    updated_at: new Date().toISOString(),
  };
}

export function maskUserSettingsForClient(settings) {
  const s = settings || DEFAULT_USER_SETTINGS;
  return {
    ai: {
      llm_base_url: s.ai?.llm_base_url || DEFAULT_USER_SETTINGS.ai.llm_base_url,
      llm_api_key: maskSecret(s.ai?.llm_api_key),
      llm_api_key_set: Boolean(s.ai?.llm_api_key),
      llm_model: s.ai?.llm_model || DEFAULT_USER_SETTINGS.ai.llm_model,
      stt_base_url: s.ai?.stt_base_url || DEFAULT_USER_SETTINGS.ai.stt_base_url,
      stt_api_key: maskSecret(s.ai?.stt_api_key),
      stt_api_key_set: Boolean(s.ai?.stt_api_key),
      stt_model: s.ai?.stt_model || DEFAULT_USER_SETTINGS.ai.stt_model,
    },
    smtp: {
      host: s.smtp?.host || '',
      port: s.smtp?.port || 465,
      secure: s.smtp?.secure || 'ssl',
      user: s.smtp?.user || '',
      pass: maskSecret(s.smtp?.pass),
      pass_set: Boolean(s.smtp?.pass),
      from: s.smtp?.from || '',
      from_name: s.smtp?.from_name || 'Bilibili AI Summary',
      to: s.smtp?.to || '',
    },
  };
}

export async function readUserSettings(storage, username) {
  if (!storage?.isConfigured) return sanitizeUserSettings(DEFAULT_USER_SETTINGS);
  const raw = await storage.getJson(userKey(username, 'settings.json'), null);
  return sanitizeUserSettings(raw || DEFAULT_USER_SETTINGS);
}

export async function saveUserSettings(storage, username, patch) {
  const prev = await readUserSettings(storage, username);
  const next = sanitizeUserSettings(patch, prev);
  await storage.putJson(userKey(username, 'settings.json'), next);
  return next;
}

export function resolveAiRuntime(userSettings, perms, env) {
  const canCustom = Boolean(perms?.can_custom_ai);
  const canSys = Boolean(perms?.can_use_system_ai);
  const uAi = userSettings?.ai || {};

  let llmBaseUrl = '';
  let llmApiKey = '';
  let llmModel = '';
  if (canCustom && uAi.llm_api_key) {
    llmBaseUrl = uAi.llm_base_url || 'https://api.siliconflow.cn/v1';
    llmApiKey = uAi.llm_api_key;
    llmModel = uAi.llm_model || 'Qwen/Qwen2.5-7B-Instruct';
  } else if (canSys && (env.LLM_API_KEY || env.SILICONFLOW_API_KEY)) {
    llmBaseUrl = (env.LLM_BASE_URL || 'https://api.siliconflow.cn/v1').replace(/\/+$/, '');
    llmApiKey = env.LLM_API_KEY || env.SILICONFLOW_API_KEY;
    llmModel = (canCustom && uAi.llm_model) ? uAi.llm_model : (env.LLM_MODEL || 'Qwen/Qwen2.5-7B-Instruct');
  }

  let sttBaseUrl = '';
  let sttApiKey = '';
  let sttModel = '';
  if (canCustom && uAi.stt_api_key) {
    sttBaseUrl = uAi.stt_base_url || 'https://api.siliconflow.cn/v1';
    sttApiKey = uAi.stt_api_key;
    sttModel = uAi.stt_model || 'FunAudioLLM/SenseVoiceSmall';
  } else if (canSys && (env.STT_API_KEY || env.SILICONFLOW_API_KEY || env.GROQ_API_KEY)) {
    if (env.STT_API_KEY) {
      sttBaseUrl = (env.STT_BASE_URL || 'https://api.siliconflow.cn/v1').replace(/\/+$/, '');
      sttApiKey = env.STT_API_KEY;
      sttModel = (canCustom && uAi.stt_model) ? uAi.stt_model : (env.STT_MODEL || 'FunAudioLLM/SenseVoiceSmall');
    } else if (env.SILICONFLOW_API_KEY) {
      sttBaseUrl = 'https://api.siliconflow.cn/v1';
      sttApiKey = env.SILICONFLOW_API_KEY;
      sttModel = 'FunAudioLLM/SenseVoiceSmall';
    } else if (env.GROQ_API_KEY) {
      sttBaseUrl = 'https://api.groq.com/openai/v1';
      sttApiKey = env.GROQ_API_KEY;
      sttModel = 'whisper-large-v3-turbo';
    }
  }

  return { llmBaseUrl, llmApiKey, llmModel, sttBaseUrl, sttApiKey, sttModel };
}

export function resolveSmtpRuntime(userSettings, perms, env) {
  const canCustom = Boolean(perms?.can_custom_smtp);
  const canSys = Boolean(perms?.can_use_system_smtp);
  const uSmtp = userSettings?.smtp || {};

  if (canCustom && uSmtp.host && uSmtp.user && uSmtp.pass) {
    return { ...uSmtp };
  }
  if (canSys && env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) {
    return {
      host: env.SMTP_HOST,
      port: parseInt(env.SMTP_PORT || '465', 10) || 465,
      secure: env.SMTP_SECURE || 'ssl',
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
      from: env.SMTP_FROM || env.SMTP_USER,
      from_name: env.SMTP_FROM_NAME || 'Bilibili AI Summary',
      to: uSmtp.to || env.SMTP_TO || '',
    };
  }
  return null;
}

export function normalizeBaseUrl(raw) {
  const clean = String(raw || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  return clean;
}

export async function discoverOpenAiModels(baseUrl, apiKey) {
  const clean = normalizeBaseUrl(baseUrl);
  if (!clean) throw new Error('请先填写 Base URL');
  if (!apiKey) throw new Error('请先填写 API Key');

  const candidates = clean.endsWith('/v1') || clean.includes('/v1/') || clean.includes('/openai')
    ? [`${clean}/models`]
    : [`${clean}/v1/models`, `${clean}/models`];

  let lastErr = '';
  for (const endpoint of candidates) {
    try {
      const resp = await fetch(endpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!resp.ok) {
        const t = await resp.text().catch(() => '');
        lastErr = `HTTP ${resp.status}: ${t.slice(0, 120)}`;
        continue;
      }
      const data = await resp.json();
      const rawList = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
      const models = rawList
        .map(m => (typeof m === 'string' ? m : (m?.id || m?.name || '')))
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));
      return { ok: true, endpoint, models: [...new Set(models)] };
    } catch (e) {
      lastErr = e.message;
    }
  }
  throw new Error(lastErr || '未能识别到模型列表');
}

export async function callOpenAiChat(runtime, messages, maxTokens = 1600) {
  if (!runtime?.llmApiKey || !runtime?.llmBaseUrl) {
    throw new Error('未配置可用的 AI 总结 API Key（请在设置中配置或联系管理员开启系统配额）');
  }
  const base = normalizeBaseUrl(runtime.llmBaseUrl);
  const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${runtime.llmApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: runtime.llmModel || 'Qwen/Qwen2.5-7B-Instruct',
      messages,
      temperature: 0.35,
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(35000),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`AI 总结请求失败 (${resp.status}): ${errText.slice(0, 180)}`);
  }
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error('AI 模型返回内容为空');
  return content;
}

async function fetchBiliInfoRobust(bvid, env) {
  // 1. Try direct Bilibili API first (zero external dependency)
  try {
    const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers: { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(5000),
    });
    if (r.ok) {
      const d = await r.json();
      if (d?.code === 0 && d?.data) return d.data;
    }
  } catch {}
  // 2. Fallback to optional BILI_PROXY_URL
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  if (proxyBase) {
    try {
      const r = await fetch(`${proxyBase}/api/bili-info?bvid=${encodeURIComponent(bvid)}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) {
        const d = await r.json();
        if (d?.info) return d.info;
      }
    } catch {}
  }
  return null;
}

function formatSubtitleTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

async function fetchBiliSubtitleFast(bvid, pNum, cid, env) {
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  if (proxyBase) {
    try {
      const r = await fetch(`${proxyBase}/api/bili-subtitle?bvid=${encodeURIComponent(bvid)}&p=${pNum}`, {
        signal: AbortSignal.timeout(4500),
      });
      if (r.ok) {
        const d = await r.json();
        if (d?.ok && d?.text && d.text.length >= 40) return d.text;
      }
    } catch {}
  }
  if (cid) {
    try {
      const r = await fetch(`https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`, {
        headers: { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(4500),
      });
      if (r.ok) {
        const d = await r.json();
        const subs = d?.data?.subtitle?.subtitles;
        if (Array.isArray(subs) && subs.length > 0 && subs[0].subtitle_url) {
          let subUrl = subs[0].subtitle_url;
          if (subUrl.startsWith('//')) subUrl = 'https:' + subUrl;
          const sr = await fetch(subUrl, { signal: AbortSignal.timeout(4500) });
          if (sr.ok) {
            const sd = await sr.json();
            const body = Array.isArray(sd?.body) ? sd.body : [];
            const lines = body.map(it => `[${formatSubtitleTime(it.from)}] ${String(it.content || '').trim()}`).filter(Boolean);
            const joined = lines.join('\n');
            if (joined.length >= 40) return joined;
          }
        }
      }
    } catch {}
  }
  return '';
}

async function fetchPlayableAudioUrl(bvid, pNum, cid, env) {
  // 1. Direct Bilibili playurl (DASH audio stream is smallest & fastest)
  if (cid) {
    try {
      const api = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=16&fnval=16&otype=json`;
      const r = await fetch(api, {
        headers: { 'User-Agent': BILI_UA, Referer: `https://www.bilibili.com/video/${bvid}` },
        signal: AbortSignal.timeout(6000),
      });
      if (r.ok) {
        const d = await r.json();
        const audios = d?.data?.dash?.audio;
        if (Array.isArray(audios) && audios.length > 0) {
          const sorted = [...audios].sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0));
          const u = sorted[0].baseUrl || sorted[0].base_url;
          if (u) return { url: u, ext: 'm4a', mime: 'audio/mp4' };
        }
        const durl = d?.data?.durl;
        if (Array.isArray(durl) && durl[0]?.url) {
          return { url: durl[0].url, ext: 'mp4', mime: 'video/mp4' };
        }
      }
    } catch {}
  }

  // 2. Fallback to BILI_PROXY_URL /api/bili-preview (returns html5 mp4 stream)
  const proxyBase = (env.BILI_PROXY_URL || BILI_PROXY_DEF).replace(/\/+$/, '');
  if (proxyBase) {
    try {
      const r = await fetch(`${proxyBase}/api/bili-preview?bvid=${encodeURIComponent(bvid)}&p=${pNum}`, {
        signal: AbortSignal.timeout(7000),
      });
      if (r.ok) {
        const d = await r.json();
        if (d?.url) return { url: d.url, ext: 'mp4', mime: 'video/mp4' };
      }
    } catch {}
  }
  return null;
}

async function transcribeWithStt(audioBuf, mime, ext, runtime) {
  if (!runtime?.sttApiKey || !runtime?.sttBaseUrl) {
    throw new Error('未配置可用的语音转文字 (STT) API Key');
  }
  const base = normalizeBaseUrl(runtime.sttBaseUrl);
  const endpoint = base.endsWith('/audio/transcriptions') ? base : `${base}/audio/transcriptions`;
  const fd = new FormData();
  fd.append('file', new Blob([audioBuf], { type: mime || 'audio/mp4' }), `audio.${ext || 'm4a'}`);
  fd.append('model', runtime.sttModel || 'FunAudioLLM/SenseVoiceSmall');

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.sttApiKey}` },
    body: fd,
    signal: AbortSignal.timeout(60000),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`语音转录失败 (${resp.status}): ${errText.slice(0, 180)}`);
  }
  const data = await resp.json();
  const text = (data?.text || '').trim();
  if (!text) throw new Error('语音转录结果为空');
  return text;
}

function simpleMdToHtml(md) {
  return String(md || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/^### (.+)$/gm, '<h3 style="margin:14px 0 6px;font-size:16px">$1</h3>')
    .replace(/^## (.+)$/gm, '<h2 style="margin:16px 0 8px;font-size:18px">$1</h2>')
    .replace(/^# (.+)$/gm, '<h1 style="margin:16px 0 8px;font-size:20px">$1</h1>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/^- (.+)$/gm, '<li style="margin:4px 0">$1</li>')
    .replace(/\n/g, '<br>');
}

export async function runNativeCloudflarePipeline({
  storage,
  env,
  username,
  job,
  userSettings,
  perms,
  summaryTemplate = '',
  customEmail = '',
}) {
  const pendingKey = userKey(username, `pending/${job.id}.json`);
  const resultKey = userKey(username, `results/${job.id}.json`);
  const historyKey = userKey(username, 'history.json');

  const updatePending = async (patch) => {
    Object.assign(job, patch, { updated_at: new Date().toISOString() });
    await storage.putJson(pendingKey, job).catch(() => {});
  };

  try {
    const aiRuntime = resolveAiRuntime(userSettings, perms, env);
    await updatePending({ stage: 'downloading', stage_message: '正在获取视频信息与字幕...' });

    const info = await fetchBiliInfoRobust(job.bvid, env);
    const pages = Array.isArray(info?.pages) ? info.pages : [];
    const matchedPage = pages.find(pg => Number(pg.page) === (job.p || 1)) || pages[0];
    const cid = matchedPage?.cid || info?.cid || 0;

    if (info) {
      if (!job.title || job.title === job.bvid) {
        let t = info.title || job.bvid;
        if (pages.length > 1 && matchedPage?.part) t = `${t} [P${job.p || 1}: ${matchedPage.part}]`;
        job.title = t;
      }
      if (!job.owner && info.owner?.name) job.owner = info.owner.name;
      if (!job.pic && info.pic) job.pic = String(info.pic).replace(/^http:\/\//, 'https://');
      if (!job.duration) {
        const dur = matchedPage?.duration || info.duration || 0;
        if (dur) {
          const m = Math.floor(dur / 60);
          const s = dur % 60;
          job.duration = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        }
      }
    }

    // Fast path: Bilibili subtitles
    let transcript = await fetchBiliSubtitleFast(job.bvid, job.p || 1, cid, env);
    let sourceTag = 'subtitle';

    if (!transcript) {
      await updatePending({ stage: 'downloading', stage_message: '未找到公开字幕，正在下载音频流...' });
      const media = await fetchPlayableAudioUrl(job.bvid, job.p || 1, cid, env);
      if (!media || !media.url) {
        throw new Error('无法获取该视频的音频流或字幕（可能受版权/地区限制）');
      }
      const mediaResp = await fetch(media.url, {
        headers: { 'User-Agent': BILI_UA, Referer: `https://www.bilibili.com/video/${job.bvid}` },
        signal: AbortSignal.timeout(45000),
      });
      if (!mediaResp.ok) {
        throw new Error(`音频流下载失败 (HTTP ${mediaResp.status})`);
      }
      const cl = parseInt(mediaResp.headers.get('content-length') || '0', 10);
      if (cl > MAX_AUDIO_BYTES) {
        throw new Error(`视频音频体积 (${Math.round(cl / 1048576)}MB) 超过 Cloudflare 单次转录上限 (24MB)`);
      }
      const buf = await mediaResp.arrayBuffer();
      if (buf.byteLength > MAX_AUDIO_BYTES) {
        throw new Error(`视频音频体积 (${Math.round(buf.byteLength / 1048576)}MB) 超过 Cloudflare 单次转录上限 (24MB)`);
      }

      await updatePending({ stage: 'transcribing', stage_message: '正在进行 AI 语音转录...' });
      transcript = await transcribeWithStt(buf, media.mime, media.ext, aiRuntime);
      sourceTag = 'stt';
    }

    await updatePending({ stage: 'summarizing', stage_message: '正在生成 AI 视频总结...' });

    const sysPrompt = summaryTemplate
      ? `你是一个专业的内容总结助手。请严格遵循以下指令与格式输出中文总结：\n${summaryTemplate}`
      : `你是一个专业的 B 站视频内容分析助手。请根据视频转录内容，输出结构清晰、信息密度高的中文 Markdown 总结，包含：\n1. **核心主旨**（2-3句话概括）\n2. **分点详解**（保留关键 [mm:ss] 时间戳，便于跳转）\n3. **金句 / 关键结论**`;

    const summary = await callOpenAiChat(aiRuntime, [
      { role: 'system', content: sysPrompt },
      {
        role: 'user',
        content: `视频标题：${job.title || job.bvid}\nUP主：${job.owner || '未知'}\n转录来源：${sourceTag === 'subtitle' ? 'B站字幕' : 'AI语音识别'}\n\n内容：\n${transcript.slice(0, 14000)}`,
      },
    ], 1600);

    const completedJob = {
      ...job,
      status: 'completed',
      stage: 'completed',
      summary,
      summaries: { ...(job.summaries || {}), 精炼日报: summary },
      transcript,
      transcript_source: sourceTag,
      updated_at: new Date().toISOString(),
    };

    await storage.putJson(resultKey, completedJob);
    await storage.delete(pendingKey);

    // Update per-user history
    const hist = (await storage.getJson(historyKey, { jobs: [] })) || { jobs: [] };
    const prevJobs = Array.isArray(hist.jobs) ? hist.jobs : [];
    const nextJobs = [completedJob, ...prevJobs.filter(j => j.id !== completedJob.id)].slice(0, 100);
    await storage.putJson(historyKey, { jobs: nextJobs, updated_at: new Date().toISOString() });

    // Optional SMTP delivery
    if (job.send_email) {
      const smtpRuntime = resolveSmtpRuntime(userSettings, perms, env);
      const toAddr = customEmail || smtpRuntime?.to || '';
      if (smtpRuntime && toAddr) {
        try {
          await sendSmtpEmail(smtpRuntime, {
            to: toAddr,
            subject: `[B站AI摘要] ${completedJob.title || completedJob.bvid}`,
            html: buildSummaryEmailHtml({
              title: completedJob.title,
              owner: completedJob.owner,
              duration: completedJob.duration,
              bvid: completedJob.bvid,
              pic: completedJob.pic,
              summaryHtml: simpleMdToHtml(summary),
              style: job.email_style || 'editorial',
            }),
          });
        } catch (mailErr) {
          console.error('SMTP delivery error:', mailErr.message);
        }
      }
    }

    return completedJob;
  } catch (err) {
    const failedJob = {
      ...job,
      status: 'failed',
      stage: 'failed',
      error: err.message || '处理失败',
      updated_at: new Date().toISOString(),
    };
    await storage.putJson(resultKey, failedJob).catch(() => {});
    await storage.delete(pendingKey).catch(() => {});
    return failedJob;
  }
}
