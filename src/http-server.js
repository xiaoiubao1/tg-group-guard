'use strict';
// 网站验证页：同传话 bot 的 Turnstile 流程，只支持 CF 验证。
// 路由：GET /guard/verify?t=token
//       POST /guard/verify/submit {token, turnstileToken}
//       GET /guard/healthz
const http = require('http');

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function page({ title, body, token = '', sitekey = '' }) {
  const tsBlock = sitekey ? `
    <div class="cf-turnstile" data-sitekey="${esc(sitekey)}" data-callback="onTsSuccess"></div>
    <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
    <script>function onTsSuccess(t){submitAnswer({turnstileToken:t});}</script>` : '';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f3f6fb;
       display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}
  .card{background:#fff;border-radius:16px;box-shadow:0 8px 32px rgba(0,0,0,.08);
        padding:28px 24px;max-width:400px;width:100%;text-align:center}
  h1{font-size:20px;margin:0 0 8px}
  .sub{color:#666;font-size:14px;line-height:1.6;margin:0 0 20px}
  .cf-turnstile{display:flex;justify-content:center;min-height:65px}
  .notice{font-size:13px;color:#888;margin-top:16px}
  .notice a{color:#2481cc;text-decoration:none}
  #status{font-size:14px;color:#c0392b;min-height:20px;margin-top:16px}
  .ok-icon{width:64px;height:64px;border-radius:50%;background:#e8f7ee;color:#16834a;
           display:grid;place-items:center;font-size:36px;font-weight:700;margin:4px auto 18px}
</style></head>
<body><div class="card" id="card">
  <h1>${esc(title)}</h1>
  <p class="sub">${body}</p>
  ${tsBlock}
  <div id="status"></div>
</div>
<script>
const token=${JSON.stringify(token)};
let submitting=false;
async function submitAnswer(payload){
  if(submitting)return; submitting=true;
  const statusEl=document.getElementById('status');
  statusEl.textContent='正在验证…';
  try{
    const r=await fetch('/guard/verify/submit',{method:'POST',
      headers:{'content-type':'application/json'},
      body:JSON.stringify(Object.assign({token,client:{
        lang:navigator.language||'',
        tz:(Intl.DateTimeFormat().resolvedOptions().timeZone)||'',
        platform:navigator.platform||'',
        screen:screen.width+'x'+screen.height,
      }},payload))});
    const result=await r.json().catch(()=>({}));
    if(r.ok&&result.ok){
      document.getElementById('card').innerHTML=
        '<div class="ok-icon">✓</div><h1>验证成功！</h1>'+
        '<p class="sub">禁言已解除（或入群申请已批准）。<br>现在可以关闭此页面，返回 Telegram 正常发言。</p>';
      return;
    }
    statusEl.textContent=result.error||'验证失败，请重试。';
  }catch(e){ statusEl.textContent='网络异常，请稍后重试。'; }
  submitting=false;
}
</script>
</body></html>`;
}

function createGuardHttpServer(bot, log = console.log) {
  const server = http.createServer(async (req, res) => {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, {
        'content-type': type, 'cache-control': 'no-store',
        'content-security-policy':
          "default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; " +
          "frame-src https://challenges.cloudflare.com; style-src 'unsafe-inline'; connect-src 'self'",
        ...extra,
      });
      res.end(body);
    };
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/guard/healthz' || url.pathname === '/healthz') {
        return send(200, 'text/plain; charset=utf-8', 'ok');
      }
      if (req.method === 'GET' && url.pathname === '/guard/verify') {
        const token = url.searchParams.get('t') || '';
        const found = bot.findPendingBy('webToken', token);
        if (!found || found.p.expiresAt <= Date.now()) {
          return send(410, 'text/html; charset=utf-8', page({
            title: '验证链接已失效',
            body: '这个链接已超时或已完成验证。如仍被禁言，请联系群管理员，或退群重新加入。',
          }));
        }
        return send(200, 'text/html; charset=utf-8', page({
          title: '入群验证',
          body: '请完成下方的人机验证，通过后即可正常发言。',
          token, sitekey: bot.turnstileSitekey,
        }));
      }
      if (req.method === 'POST' && url.pathname === '/guard/verify/submit') {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 16384) return send(413, 'application/json', JSON.stringify({ ok: false, error: '请求过大' }));
          chunks.push(c);
        }
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 空 */ }
        const ip = String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '')
          .replace(/^::ffff:/, '');
        const result = await bot.submitWebVerify(String(data.token || ''), {
          turnstileToken: String(data.turnstileToken || ''),
          ip,
          country: String(req.headers['cf-ipcountry'] || ''),
          ua: String(req.headers['user-agent'] || ''),
          client: (data.client && typeof data.client === 'object') ? data.client : null,
        });
        return send(result.ok ? 200 : (result.status || 403),
          'application/json; charset=utf-8', JSON.stringify(result));
      }
      return send(404, 'text/plain; charset=utf-8', 'not found');
    } catch (e) {
      log('[http] 处理失败:', e.message);
      if (!res.headersSent) send(500, 'text/plain; charset=utf-8', 'internal error');
    }
  });
  return server;
}

module.exports = { createGuardHttpServer };
