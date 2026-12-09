/**
 * Native SMTP Client for Cloudflare Workers using cloudflare:sockets
 * Supports SSL/TLS (port 465), STARTTLS (port 587), and Plain (port 25).
 */

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(String(str || ''));
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function wrapBase64(b64, width = 76) {
  const lines = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join('\r\n');
}

function encodeMimeHeader(text) {
  const s = String(text || '');
  if (/^[\x20-\x7E]*$/.test(s)) return s;
  return `=?UTF-8?B?${toBase64Utf8(s)}?=`;
}

class SmtpLineReader {
  constructor(readable) {
    this.reader = readable.getReader();
    this.decoder = new TextDecoder();
    this.buf = '';
  }

  async readLine() {
    while (true) {
      const idx = this.buf.indexOf('\n');
      if (idx >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, '');
        this.buf = this.buf.slice(idx + 1);
        return line;
      }
      const { value, done } = await this.reader.read();
      if (done) {
        if (this.buf.length > 0) {
          const rest = this.buf.replace(/\r$/, '');
          this.buf = '';
          return rest;
        }
        throw new Error('SMTP 连接意外关闭');
      }
      this.buf += this.decoder.decode(value, { stream: true });
    }
  }

  async readResponse() {
    const lines = [];
    let code = 0;
    while (true) {
      const line = await this.readLine();
      lines.push(line);
      const m = line.match(/^(\d{3})([ -])(.*)$/);
      if (!m) continue;
      code = parseInt(m[1], 10);
      if (m[2] === ' ') break;
    }
    return { code, lines, text: lines.join('\n') };
  }

  release() {
    try { this.reader.releaseLock(); } catch {}
  }
}

export async function sendSmtpEmail(smtpCfg, mail) {
  const host = String(smtpCfg?.host || '').trim();
  const port = parseInt(smtpCfg?.port || '465', 10) || 465;
  const user = String(smtpCfg?.user || '').trim();
  const pass = String(smtpCfg?.pass || '');
  const fromEmail = String(smtpCfg?.from || user).trim();
  const fromName = String(smtpCfg?.from_name || 'Bilibili AI Summary').trim();
  const toList = String(mail?.to || smtpCfg?.to || '')
    .split(/[,;\s]+/)
    .map(s => s.trim())
    .filter(s => s.includes('@'));

  if (!host) throw new Error('SMTP 服务器地址未配置');
  if (!user || !pass) throw new Error('SMTP 账号或授权码未配置');
  if (!fromEmail) throw new Error('发件人邮箱未配置');
  if (!toList.length) throw new Error('收件人邮箱未配置');

  let secure = String(smtpCfg?.secure || '').toLowerCase();
  if (!secure) {
    secure = port === 465 ? 'ssl' : (port === 587 ? 'starttls' : 'none');
  }

  let connectFn;
  try {
    const mod = await import('cloudflare:sockets');
    connectFn = mod.connect;
  } catch {
    throw new Error('当前运行环境不支持 cloudflare:sockets TCP 连接');
  }

  const transportOpt = secure === 'ssl' ? 'on' : (secure === 'starttls' ? 'starttls' : 'off');
  let socket = connectFn({ hostname: host, port }, { secureTransport: transportOpt });
  let reader = new SmtpLineReader(socket.readable);
  let writer = socket.writable.getWriter();
  const enc = new TextEncoder();

  const sendCmd = async (cmd, expectedCodes) => {
    await writer.write(enc.encode(cmd + '\r\n'));
    const resp = await reader.readResponse();
    if (expectedCodes && !expectedCodes.includes(resp.code)) {
      throw new Error(`SMTP 命令失败 (${cmd.split(' ')[0]}): ${resp.code} ${resp.text}`);
    }
    return resp;
  };

  try {
    const greet = await reader.readResponse();
    if (greet.code !== 220) {
      throw new Error(`SMTP 握手失败: ${greet.code} ${greet.text}`);
    }

    const ehloHost = 'bilisum.worker';
    let ehlo = await sendCmd(`EHLO ${ehloHost}`, [250]);

    if (secure === 'starttls') {
      await sendCmd('STARTTLS', [220]);
      reader.release();
      writer.releaseLock();
      socket = socket.startTls();
      reader = new SmtpLineReader(socket.readable);
      writer = socket.writable.getWriter();
      ehlo = await sendCmd(`EHLO ${ehloHost}`, [250]);
    }

    const caps = ehlo.text.toUpperCase();
    if (caps.includes('AUTH') && caps.includes('PLAIN') && !caps.includes('LOGIN')) {
      const plainToken = toBase64Utf8(`\0${user}\0${pass}`);
      await sendCmd(`AUTH PLAIN ${plainToken}`, [235]);
    } else {
      await sendCmd('AUTH LOGIN', [334]);
      await sendCmd(toBase64Utf8(user), [334]);
      await sendCmd(toBase64Utf8(pass), [235]);
    }

    await sendCmd(`MAIL FROM:<${fromEmail}>`, [250]);
    for (const rcpt of toList) {
      await sendCmd(`RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await sendCmd('DATA', [354]);

    const subject = encodeMimeHeader(mail.subject || 'B站视频 AI 摘要');
    const fromHeader = fromName ? `${encodeMimeHeader(fromName)} <${fromEmail}>` : `<${fromEmail}>`;
    const htmlBody = wrapBase64(toBase64Utf8(mail.html || '<p>No content</p>'));
    const msgId = `<${crypto.randomUUID()}@${host}>`;

    const rawMsg = [
      `From: ${fromHeader}`,
      `To: ${toList.map(r => `<${r}>`).join(', ')}`,
      `Subject: ${subject}`,
      `Message-ID: ${msgId}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      htmlBody,
      '.',
    ].join('\r\n');

    await writer.write(enc.encode(rawMsg + '\r\n'));
    const dataResp = await reader.readResponse();
    if (dataResp.code !== 250) {
      throw new Error(`SMTP 发送正文失败: ${dataResp.code} ${dataResp.text}`);
    }

    try { await sendCmd('QUIT', [221, 250]); } catch {}
    return { ok: true, to: toList, messageId: msgId };
  } finally {
    try { reader.release(); } catch {}
    try { writer.releaseLock(); } catch {}
    try { await socket.close(); } catch {}
  }
}

export function buildSummaryEmailHtml({ title, owner, duration, bvid, pic, summaryHtml, style = 'editorial' }) {
  const url = `https://www.bilibili.com/video/${bvid}`;
  const coverBlock = pic
    ? `<td style="width:260px;vertical-align:top;padding-right:18px"><a href="${url}" target="_blank"><img src="${pic}" alt="" style="width:260px;height:146px;object-fit:cover;border-radius:10px;display:block;border:1px solid #e5e7eb"></a></td>`
    : '';
  const accent = style === 'midnight' ? '#6366f1' : (style === 'mint' ? '#059669' : '#fb7299');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:18px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;color:#111827">
  <div style="max-width:1180px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden">
    <div style="height:4px;background:${accent}"></div>
    <div style="padding:22px 24px">
      <table style="width:100%;border-collapse:collapse;margin-bottom:18px"><tr>
        ${coverBlock}
        <td style="vertical-align:top">
          <div style="font-size:12px;color:#6b7280;margin-bottom:6px">B站视频 AI 摘要 · ${bvid}</div>
          <h1 style="margin:0 0 10px;font-size:20px;line-height:1.4;color:#111827">${title || bvid}</h1>
          <div style="font-size:13px;color:#4b5563;margin-bottom:12px">UP主：<strong>${owner || '未知'}</strong>${duration ? ` &nbsp;·&nbsp; 时长：${duration}` : ''}</div>
          <a href="${url}" target="_blank" style="display:inline-block;padding:7px 14px;background:${accent};color:#ffffff;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600">在 B 站观看</a>
        </td>
      </tr></table>
      <div style="border-top:1px solid #e5e7eb;padding-top:18px;font-size:14.5px;line-height:1.75;color:#1f2937">
        ${summaryHtml}
      </div>
    </div>
    <div style="padding:12px 24px;background:#f9fafb;border-top:1px solid #e5e7eb;font-size:12px;color:#9ca3af">
      由 Bilibili AI Summary (Cloudflare Worker) 自动生成并投递
    </div>
  </div>
</body></html>`;
}
