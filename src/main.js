'use strict';
// tg-group-guard 入口：长轮询，零依赖，Node >= 18。
const fs = require('fs');
const path = require('path');
const { GuardBot } = require('./bot');
const { createGuardHttpServer } = require('./http-server');

const ROOT = path.join(__dirname, '..');
// 读 .env（KEY=VALUE，每行一条），已有的环境变量优先
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* 没有 .env 时靠环境变量 */ }

const TOKEN = process.env.BOT_TOKEN || '';
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function api(method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(70000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    const err = new Error(`${method} ${data.error_code || res.status}: ${data.description || 'unknown'}`);
    err.code = data.error_code;
    throw err;
  }
  return data.result;
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!TOKEN) {
    // 没 token 也先把验证页 HTTP 服务跑起来（方便先通 Tunnel 路由），
    // 每 10 秒看一眼 .env，token 填好后自退，看门狗会用新配置拉起。
    const { GuardBot: GB } = require('./bot');
    const bot = new GB({
      api, dataDir: DATA_DIR, log,
      publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
      turnstileSitekey: process.env.TURNSTILE_SITEKEY || '',
      turnstileSecret: process.env.TURNSTILE_SECRET || '',
    });
    bot.load();
    const httpPort = Number(process.env.HTTP_PORT || 8788);
    createGuardHttpServer(bot, log).listen(httpPort, '127.0.0.1', () => {
      log(`[wait] 没有 BOT_TOKEN，验证页服务已启动 127.0.0.1:${httpPort}，等 .env 填好 token`);
    });
    setInterval(() => {
      try {
        const env = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
        if (/^BOT_TOKEN=.+/m.test(env)) { log('[wait] 检测到 BOT_TOKEN，重启加载'); process.exit(0); }
      } catch { /* .env 还不存在 */ }
    }, 10000);
    return;
  }
  const bot = new GuardBot({
    api, dataDir: DATA_DIR, ownerId: process.env.OWNER_ID || null, log,
    publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
    turnstileSitekey: process.env.TURNSTILE_SITEKEY || '',
    turnstileSecret: process.env.TURNSTILE_SECRET || '',
  });
  bot.load();
  bot.me = await api('getMe');
  log(`[start] @${bot.me.username} (${bot.me.id}) 数据目录 ${DATA_DIR}`);
  await bot.recoverPending();
  const httpPort = Number(process.env.HTTP_PORT || 8788);
  createGuardHttpServer(bot, log).listen(httpPort, '127.0.0.1', () => {
    log(`[http] 验证页服务 127.0.0.1:${httpPort}，网站验证${bot.webConfigured() ? '已配置' : '未配置（入群验证将跳过）'}`);
  });
  await api('setMyCommands', {
    commands: [
      { command: 'guard', description: '入群管理设置面板（管理员）' },
      { command: 'setwelcome', description: '设置欢迎语（管理员）' },
      { command: 'verify', description: '回复某人消息，重新验证他（管理员）' },
      { command: 'kick', description: '移出（回复消息，管理员）' },
      { command: 'ban', description: '封禁（回复消息，管理员）' },
      { command: 'unban', description: '解封（管理员）' },
      { command: 'mute', description: '禁言，默认60分钟（回复消息，管理员）' },
      { command: 'unmute', description: '解除禁言（回复消息，管理员）' },
      { command: 'logs', description: '管理员日志，私发查看（管理员）' },
      { command: 'userinfo', description: '查用户入群IP等信息，回复消息用（管理员）' },
      { command: 'id', description: '查看群和自己的 ID' },
      { command: 'help', description: '使用说明' },
    ],
  }).catch(e => log('[warn] setMyCommands 失败:', e.message));

  let backoff = 1000;
  for (;;) {
    try {
      const updates = await api('getUpdates', {
        offset: bot.state.offset,
        timeout: 50,
        allowed_updates: ['message', 'callback_query', 'chat_member', 'chat_join_request', 'my_chat_member'],
      });
      backoff = 1000;
      for (const u of updates) {
        bot.state.offset = u.update_id + 1;
        try { await bot.handleUpdate(u); }
        catch (e) { log('[update] 处理失败:', e.message); }
      }
      if (updates.length) bot.save();
      fs.writeFileSync(path.join(DATA_DIR, 'heartbeat.json'), JSON.stringify({
        time: new Date().toISOString(), username: bot.me.username,
        chats: Object.keys(bot.state.chats).length,
        pending: Object.keys(bot.state.pending).length,
      }));
    } catch (e) {
      if (e.code === 409) log('[error] 409 冲突：同一个 token 有另一个实例在轮询，检查是不是重复启动了');
      else if (e.code === 401) { log('[fatal] 401：BOT_TOKEN 无效或已被 revoke'); process.exit(3); }
      else log('[poll] 失败:', e.message);
      await new Promise(r => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60000);
    }
  }
}

main().catch(e => { log('[fatal]', e.message); process.exit(1); });
