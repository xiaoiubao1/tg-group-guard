'use strict';
// tg-group-guard 核心逻辑：与 Telegram API 解耦，api 由外部注入，便于虚拟测试。
const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG = {
  verify: true,            // 入群验证（禁言 + 算术题按钮）
  joinReqVerify: true,     // 入群申请先私聊验证，通过才批准
  welcome: true,           // 验证通过后发欢迎语
  welcomeText: '欢迎 {name} 加入 {group}！',
  welcomeDeleteSec: 60,    // 欢迎语自动删除秒数，0=不删
  serviceCleanup: true,    // 删除入群/退群系统消息
  linkGuard: 'new',        // off | new(入群24h内) | all(全体非管理员)
  timeoutSec: 120,         // 验证超时秒数
  maxWrong: 3,             // 答错上限
};
const LINK_GUARD_CYCLE = ['off', 'new', 'all'];
const LINK_GUARD_LABEL = { off: '关', new: '新人24h', all: '全体' };
const TIMEOUT_CYCLE = [60, 120, 300, 600];

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function displayName(u) {
  if (!u) return '用户';
  return [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id);
}
function mention(u) {
  return `<a href="tg://user?id=${u.id}">${esc(displayName(u))}</a>`;
}
const RESTRICTED = {
  can_send_messages: false, can_send_audios: false, can_send_documents: false,
  can_send_photos: false, can_send_videos: false, can_send_video_notes: false,
  can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false,
  can_add_web_page_previews: false, can_change_info: false, can_invite_users: false,
  can_pin_messages: false, can_manage_topics: false,
};
const UNRESTRICTED = {
  can_send_messages: true, can_send_audios: true, can_send_documents: true,
  can_send_photos: true, can_send_videos: true, can_send_video_notes: true,
  can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true,
  can_add_web_page_previews: true, can_change_info: false, can_invite_users: true,
  can_pin_messages: false, can_manage_topics: false,
};

class GuardBot {
  constructor({ api, dataDir, ownerId = null, log = console.log, rng = Math.random }) {
    this.api = api;
    this.dataDir = dataDir;
    this.ownerId = ownerId ? Number(ownerId) : null;
    this.log = log;
    this.rng = rng;
    this.me = null;
    this.timers = new Map();
    this.adminCache = new Map(); // chatId:userId -> {admin, exp}
    this.state = { offset: 0, chats: {}, pending: {} };
    this._saveTimer = null;
  }

  // ---------- 持久化 ----------
  stateFile() { return path.join(this.dataDir, 'data.json'); }
  load() {
    try {
      const raw = fs.readFileSync(this.stateFile(), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') this.state = { offset: 0, chats: {}, pending: {}, ...parsed };
    } catch { /* 首次运行 */ }
  }
  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this.saveNow(); }, 300);
  }
  saveNow() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.stateFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    fs.renameSync(tmp, this.stateFile());
  }
  chat(chatId, title) {
    const key = String(chatId);
    if (!this.state.chats[key]) {
      this.state.chats[key] = {
        title: title || '', config: { ...DEFAULT_CONFIG },
        stats: { joined: 0, passed: 0, failed: 0, linkDeleted: 0 },
        joinedAt: {}, strikes: {},
      };
    }
    if (title) this.state.chats[key].title = title;
    const c = this.state.chats[key];
    c.config = { ...DEFAULT_CONFIG, ...c.config };
    return c;
  }

  // ---------- 工具 ----------
  async tryApi(method, params) {
    try { return await this.api(method, params); }
    catch (e) { this.log(`[api] ${method} 失败: ${e.message}`); return null; }
  }
  async isAdmin(chatId, userId) {
    if (this.ownerId && Number(userId) === this.ownerId) return true;
    const key = `${chatId}:${userId}`;
    const hit = this.adminCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.admin;
    const m = await this.tryApi('getChatMember', { chat_id: chatId, user_id: userId });
    const admin = !!m && (m.status === 'creator' || m.status === 'administrator');
    this.adminCache.set(key, { admin, exp: Date.now() + 5 * 60 * 1000 });
    return admin;
  }
  makeQuestion() {
    const a = 2 + Math.floor(this.rng() * 8);
    const b = 2 + Math.floor(this.rng() * 8);
    const plus = this.rng() < 0.5;
    const [x, y] = plus ? [a, b] : [Math.max(a, b), Math.min(a, b)];
    const answer = plus ? x + y : x - y;
    const opts = new Set([answer]);
    while (opts.size < 3) {
      const d = answer + (Math.floor(this.rng() * 5) - 2 || 3);
      if (d >= 0) opts.add(d);
    }
    const options = [...opts].sort(() => this.rng() - 0.5);
    return { text: `${x} ${plus ? '+' : '-'} ${y} = ?`, answer, options };
  }
  verifyKeyboard(chatId, userId, options) {
    return { inline_keyboard: [options.map(o => ({
      text: String(o), callback_data: `v:${chatId}:${userId}:${o}`,
    }))] };
  }

  // ---------- 验证流程 ----------
  async startVerify({ chatId, chatTitle, user, type, userChatId }) {
    const c = this.chat(chatId, chatTitle);
    const key = `${chatId}:${user.id}`;
    if (this.state.pending[key]) return; // 已在验证中，去重
    const q = this.makeQuestion();
    const p = {
      chatId, chatTitle: chatTitle || c.title, userId: user.id,
      userName: displayName(user), type, userChatId: userChatId || null,
      answer: q.answer, attempts: 0, messageId: null, verifyChatId: null,
      expiresAt: Date.now() + c.config.timeoutSec * 1000,
    };
    this.state.pending[key] = p;
    c.stats.joined++; this.save();

    if (type === 'join') {
      await this.tryApi('restrictChatMember', { chat_id: chatId, user_id: user.id, permissions: RESTRICTED });
      const msg = await this.tryApi('sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: `${mention(user)} 欢迎加入！请在 <b>${c.config.timeoutSec} 秒</b>内完成验证，否则将被移出群聊。\n\n<b>${esc(q.text)}</b>`,
        reply_markup: this.verifyKeyboard(chatId, user.id, q.options),
      });
      if (msg) { p.messageId = msg.message_id; p.verifyChatId = chatId; }
    } else { // request：私聊验证
      const msg = await this.tryApi('sendMessage', {
        chat_id: userChatId, parse_mode: 'HTML',
        text: `你申请加入「<b>${esc(chatTitle || c.title)}</b>」，请在 <b>${c.config.timeoutSec} 秒</b>内完成验证，通过后自动批准。\n\n<b>${esc(q.text)}</b>`,
        reply_markup: this.verifyKeyboard(chatId, user.id, q.options),
      });
      if (!msg) {
        // 私聊发不出去：不自动批准，留给管理员手动处理
        delete this.state.pending[key]; this.save();
        await this.tryApi('sendMessage', {
          chat_id: chatId, parse_mode: 'HTML',
          text: `收到 ${mention(user)} 的入群申请，但无法私聊发送验证题，请管理员手动批准或拒绝。`,
        });
        return;
      }
      p.messageId = msg.message_id; p.verifyChatId = userChatId;
    }
    this.save();
    this.armTimer(key);
  }
  armTimer(key) {
    this.clearTimer(key);
    const p = this.state.pending[key];
    if (!p) return;
    const ms = Math.max(0, p.expiresAt - Date.now());
    this.timers.set(key, setTimeout(() => {
      this.finishVerify(key, false, '超时未验证').catch(e => this.log('[timer]', e.message));
    }, ms));
  }
  clearTimer(key) {
    const t = this.timers.get(key);
    if (t) { clearTimeout(t); this.timers.delete(key); }
  }
  async finishVerify(key, passed, reason) {
    const p = this.state.pending[key];
    if (!p) return;
    this.clearTimer(key);
    delete this.state.pending[key];
    const c = this.chat(p.chatId, p.chatTitle);
    if (p.messageId && p.verifyChatId) {
      await this.tryApi('deleteMessage', { chat_id: p.verifyChatId, message_id: p.messageId });
    }
    if (passed) {
      c.stats.passed++;
      c.joinedAt[String(p.userId)] = Date.now();
      if (p.type === 'join') {
        await this.tryApi('restrictChatMember', { chat_id: p.chatId, user_id: p.userId, permissions: UNRESTRICTED });
        if (c.config.welcome) await this.sendWelcome(c, p);
      } else {
        await this.tryApi('approveChatJoinRequest', { chat_id: p.chatId, user_id: p.userId });
        await this.tryApi('sendMessage', {
          chat_id: p.verifyChatId, parse_mode: 'HTML',
          text: `验证通过，已批准你加入「<b>${esc(p.chatTitle || c.title)}</b>」。`,
        });
        if (c.config.welcome) await this.sendWelcome(c, p);
      }
    } else {
      c.stats.failed++;
      if (p.type === 'join') {
        // 踢出但不封禁，之后还能重新加入
        await this.tryApi('banChatMember', { chat_id: p.chatId, user_id: p.userId });
        await this.tryApi('unbanChatMember', { chat_id: p.chatId, user_id: p.userId, only_if_banned: true });
        this.log(`[verify] ${p.userName}(${p.userId}) 在 ${p.chatId} ${reason}，已移出`);
      } else {
        await this.tryApi('declineChatJoinRequest', { chat_id: p.chatId, user_id: p.userId });
        await this.tryApi('sendMessage', {
          chat_id: p.verifyChatId, text: `验证未通过（${reason}），入群申请已被拒绝。`,
        });
        this.log(`[verify] ${p.userName}(${p.userId}) 申请加入 ${p.chatId} ${reason}，已拒绝`);
      }
    }
    this.save();
  }
  async sendWelcome(c, p) {
    const text = esc(c.config.welcomeText)
      .replaceAll('{name}', `<a href="tg://user?id=${p.userId}">${esc(p.userName)}</a>`)
      .replaceAll('{group}', esc(c.title || p.chatTitle || '本群'));
    const msg = await this.tryApi('sendMessage', { chat_id: p.chatId, parse_mode: 'HTML', text });
    if (msg && c.config.welcomeDeleteSec > 0) {
      setTimeout(() => {
        this.tryApi('deleteMessage', { chat_id: p.chatId, message_id: msg.message_id });
      }, c.config.welcomeDeleteSec * 1000);
    }
  }
  // 重启后恢复未完成的验证
  async recoverPending() {
    for (const key of Object.keys(this.state.pending)) {
      const p = this.state.pending[key];
      if (p.expiresAt <= Date.now()) await this.finishVerify(key, false, '超时未验证');
      else this.armTimer(key);
    }
  }

  // ---------- 管理面板（原地编辑同一条消息） ----------
  panelText(c) {
    const cfg = c.config;
    const on = v => (v ? '✅开' : '❌关');
    return [
      `🛡 <b>入群管理设置</b>（${esc(c.title || '本群')}）`,
      '',
      `入群验证：${on(cfg.verify)}`,
      `申请验证：${on(cfg.joinReqVerify)}`,
      `欢迎语：${on(cfg.welcome)}`,
      `清理系统消息：${on(cfg.serviceCleanup)}`,
      `链接拦截：${LINK_GUARD_LABEL[cfg.linkGuard]}`,
      `验证超时：${cfg.timeoutSec} 秒`,
      '',
      `统计：入群 ${c.stats.joined} · 通过 ${c.stats.passed} · 未通过 ${c.stats.failed} · 删广告链接 ${c.stats.linkDeleted}`,
      '',
      '改欢迎语：<code>/setwelcome 欢迎 {name} 加入 {group}！</code>',
    ].join('\n');
  }
  panelKeyboard(c) {
    const cfg = c.config;
    const btn = (label, action) => ({ text: label, callback_data: `p:${action}` });
    return { inline_keyboard: [
      [btn(`入群验证 ${cfg.verify ? '✅' : '❌'}`, 'verify'), btn(`申请验证 ${cfg.joinReqVerify ? '✅' : '❌'}`, 'joinreq')],
      [btn(`欢迎语 ${cfg.welcome ? '✅' : '❌'}`, 'welcome'), btn(`清理系统消息 ${cfg.serviceCleanup ? '✅' : '❌'}`, 'service')],
      [btn(`链接拦截：${LINK_GUARD_LABEL[cfg.linkGuard]}`, 'link'), btn(`超时：${cfg.timeoutSec}秒`, 'timeout')],
      [btn('关闭面板', 'close')],
    ] };
  }
  async handlePanelCallback(cb) {
    const chatId = cb.message.chat.id;
    const c = this.chat(chatId, cb.message.chat.title);
    if (!(await this.isAdmin(chatId, cb.from.id))) {
      await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '只有群管理员可以改设置', show_alert: true });
      return;
    }
    const action = cb.data.slice(2);
    const cfg = c.config;
    if (action === 'close') {
      await this.tryApi('deleteMessage', { chat_id: chatId, message_id: cb.message.message_id });
      await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id });
      return;
    }
    if (action === 'verify') cfg.verify = !cfg.verify;
    else if (action === 'joinreq') cfg.joinReqVerify = !cfg.joinReqVerify;
    else if (action === 'welcome') cfg.welcome = !cfg.welcome;
    else if (action === 'service') cfg.serviceCleanup = !cfg.serviceCleanup;
    else if (action === 'link') cfg.linkGuard = LINK_GUARD_CYCLE[(LINK_GUARD_CYCLE.indexOf(cfg.linkGuard) + 1) % LINK_GUARD_CYCLE.length];
    else if (action === 'timeout') {
      const i = TIMEOUT_CYCLE.indexOf(cfg.timeoutSec);
      cfg.timeoutSec = TIMEOUT_CYCLE[(i + 1) % TIMEOUT_CYCLE.length];
    }
    this.save();
    await this.tryApi('editMessageText', {
      chat_id: chatId, message_id: cb.message.message_id, parse_mode: 'HTML',
      text: this.panelText(c), reply_markup: this.panelKeyboard(c),
    });
    await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '已保存' });
  }

  // ---------- 命令 ----------
  async handleCommand(msg, cmd, args) {
    const chat = msg.chat;
    const isGroup = chat.type === 'group' || chat.type === 'supergroup';
    if (!isGroup) {
      if (cmd === 'start' || cmd === 'help') {
        await this.tryApi('sendMessage', {
          chat_id: chat.id, parse_mode: 'HTML',
          text: [
            '🛡 我是<b>群聊入群管理机器人</b>。',
            '',
            '用法：把我拉进群，设为管理员，并打开这三个权限：',
            '· 删除消息 · 封禁用户 · 限制成员（禁言）',
            '',
            '然后在群里发 <code>/guard</code> 打开设置面板。',
            '新人入群会先被禁言，答对算术题才放行；超时或答错 3 次会被移出。',
            '开启「申请验证」后，入群申请会先私聊答题，通过才自动批准。',
          ].join('\n'),
        });
      }
      return;
    }
    const c = this.chat(chat.id, chat.title);
    if (cmd === 'id') {
      await this.tryApi('sendMessage', { chat_id: chat.id, text: `群 ID：${chat.id}\n你的 ID：${msg.from.id}` });
      return;
    }
    const adminCmds = ['guard', 'settings', 'setwelcome', 'verify', 'kick', 'ban', 'unban', 'mute', 'unmute'];
    if (!adminCmds.includes(cmd)) return;
    if (!(await this.isAdmin(chat.id, msg.from.id))) {
      await this.tryApi('sendMessage', { chat_id: chat.id, text: '只有群管理员可以用这个命令。' });
      return;
    }
    if (cmd === 'guard' || cmd === 'settings') {
      await this.tryApi('sendMessage', {
        chat_id: chat.id, parse_mode: 'HTML',
        text: this.panelText(c), reply_markup: this.panelKeyboard(c),
      });
    } else if (cmd === 'setwelcome') {
      if (!args) {
        await this.tryApi('sendMessage', { chat_id: chat.id, text: '用法：/setwelcome 欢迎 {name} 加入 {group}！（{name}=新人，{group}=群名）' });
        return;
      }
      c.config.welcomeText = args.slice(0, 500);
      c.config.welcome = true;
      this.save();
      await this.tryApi('sendMessage', { chat_id: chat.id, text: '欢迎语已更新。' });
    } else {
      // 处置类命令：回复目标消息，或带用户 ID
      const target = msg.reply_to_message?.from
        || (args && /^\d+$/.test(args.trim()) ? { id: Number(args.trim()) } : null);
      if (!target) {
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `用法：回复对方的消息发 /${cmd}，或 /${cmd} 用户ID` });
        return;
      }
      if (cmd === 'verify') {
        await this.startVerify({ chatId: chat.id, chatTitle: chat.title, user: target, type: 'join' });
      } else if (cmd === 'kick') {
        await this.tryApi('banChatMember', { chat_id: chat.id, user_id: target.id });
        await this.tryApi('unbanChatMember', { chat_id: chat.id, user_id: target.id, only_if_banned: true });
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已移出 ${displayName(target)}。` });
      } else if (cmd === 'ban') {
        await this.tryApi('banChatMember', { chat_id: chat.id, user_id: target.id });
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已封禁 ${displayName(target)}。` });
      } else if (cmd === 'unban') {
        await this.tryApi('unbanChatMember', { chat_id: chat.id, user_id: target.id, only_if_banned: true });
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已解封 ${displayName(target)}。` });
      } else if (cmd === 'mute') {
        const mins = Math.min(10080, Math.max(1, parseInt(args, 10) || 60));
        await this.tryApi('restrictChatMember', {
          chat_id: chat.id, user_id: target.id, permissions: RESTRICTED,
          until_date: Math.floor(Date.now() / 1000) + mins * 60,
        });
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已禁言 ${displayName(target)} ${mins} 分钟。` });
      } else if (cmd === 'unmute') {
        await this.tryApi('restrictChatMember', { chat_id: chat.id, user_id: target.id, permissions: UNRESTRICTED });
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已解除 ${displayName(target)} 的禁言。` });
      }
    }
  }

  // ---------- 链接拦截 ----------
  hasLink(msg) {
    const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
    if (entities.some(e => e.type === 'url' || e.type === 'text_link')) return true;
    const text = msg.text || msg.caption || '';
    return /(https?:\/\/|www\.|t\.me\/)/i.test(text);
  }
  async handleLinkGuard(msg, c) {
    if (c.config.linkGuard === 'off' || !msg.from || msg.from.is_bot) return;
    if (!this.hasLink(msg)) return;
    if (c.config.linkGuard === 'new') {
      const joined = c.joinedAt[String(msg.from.id)];
      if (!joined || Date.now() - joined > 24 * 3600 * 1000) return; // 老成员放行
    }
    if (await this.isAdmin(msg.chat.id, msg.from.id)) return;
    await this.tryApi('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
    c.stats.linkDeleted++;
    const uid = String(msg.from.id);
    c.strikes[uid] = (c.strikes[uid] || 0) + 1;
    this.save();
    if (c.strikes[uid] >= 3) {
      c.strikes[uid] = 0;
      await this.tryApi('restrictChatMember', {
        chat_id: msg.chat.id, user_id: msg.from.id, permissions: RESTRICTED,
        until_date: Math.floor(Date.now() / 1000) + 3600,
      });
      const warn = await this.tryApi('sendMessage', {
        chat_id: msg.chat.id, parse_mode: 'HTML',
        text: `${mention(msg.from)} 多次发广告链接，已禁言 1 小时。`,
      });
      if (warn) setTimeout(() => this.tryApi('deleteMessage', { chat_id: msg.chat.id, message_id: warn.message_id }), 30000);
    } else {
      const warn = await this.tryApi('sendMessage', {
        chat_id: msg.chat.id, parse_mode: 'HTML',
        text: `${mention(msg.from)} 新人 24 小时内不能发链接，消息已删除（第 ${c.strikes[uid]} 次，满 3 次禁言 1 小时）。`,
      });
      if (warn) setTimeout(() => this.tryApi('deleteMessage', { chat_id: msg.chat.id, message_id: warn.message_id }), 15000);
    }
  }

  // ---------- update 入口 ----------
  async handleUpdate(update) {
    if (update.chat_member) {
      const cm = update.chat_member;
      const chat = cm.chat;
      if (chat.type !== 'group' && chat.type !== 'supergroup') return;
      const c = this.chat(chat.id, chat.title);
      const user = cm.new_chat_member.user;
      const wasOut = ['left', 'kicked'].includes(cm.old_chat_member.status);
      const nowIn = cm.new_chat_member.status === 'member';
      if (wasOut && nowIn && !user.is_bot && c.config.verify) {
        await this.startVerify({ chatId: chat.id, chatTitle: chat.title, user, type: 'join' });
      }
      return;
    }
    if (update.chat_join_request) {
      const r = update.chat_join_request;
      const c = this.chat(r.chat.id, r.chat.title);
      if (!c.config.joinReqVerify || r.from.is_bot) return; // 关：留给管理员手动批
      await this.startVerify({
        chatId: r.chat.id, chatTitle: r.chat.title, user: r.from,
        type: 'request', userChatId: r.user_chat_id || r.from.id,
      });
      return;
    }
    if (update.my_chat_member) {
      const cm = update.my_chat_member;
      const chat = cm.chat;
      if ((chat.type === 'group' || chat.type === 'supergroup')
          && ['member', 'administrator'].includes(cm.new_chat_member.status)
          && ['left', 'kicked'].includes(cm.old_chat_member.status)) {
        this.chat(chat.id, chat.title);
        this.save();
        await this.tryApi('sendMessage', {
          chat_id: chat.id, parse_mode: 'HTML',
          text: [
            '🛡 入群管理已就位。请把我设为<b>管理员</b>，并打开：删除消息、封禁用户、限制成员。',
            '管理员发 <code>/guard</code> 打开设置面板。',
          ].join('\n'),
        });
      }
      return;
    }
    if (update.callback_query) {
      const cb = update.callback_query;
      if (cb.data?.startsWith('p:')) { await this.handlePanelCallback(cb); return; }
      if (cb.data?.startsWith('v:')) {
        const [, chatId, userId, ans] = cb.data.split(':');
        const key = `${chatId}:${userId}`;
        const p = this.state.pending[key];
        if (!p) {
          await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '验证已结束', show_alert: true });
          return;
        }
        if (Number(cb.from.id) !== Number(userId)) {
          await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '这不是你的验证，别乱点', show_alert: true });
          return;
        }
        if (Number(ans) === p.answer) {
          await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '验证通过 ✅' });
          await this.finishVerify(key, true);
        } else {
          p.attempts++;
          const c = this.chat(p.chatId, p.chatTitle);
          if (p.attempts >= c.config.maxWrong) {
            await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '答错次数过多', show_alert: true });
            await this.finishVerify(key, false, `答错 ${p.attempts} 次`);
          } else {
            this.save();
            await this.tryApi('answerCallbackQuery', {
              callback_query_id: cb.id, show_alert: true,
              text: `答错了，还剩 ${c.config.maxWrong - p.attempts} 次机会`,
            });
          }
        }
      }
      return;
    }
    if (update.message) {
      const msg = update.message;
      const chat = msg.chat;
      const isGroup = chat.type === 'group' || chat.type === 'supergroup';
      if (isGroup) {
        const c = this.chat(chat.id, chat.title);
        // 入群/退群系统消息
        if (msg.new_chat_members || msg.left_chat_member) {
          if (msg.new_chat_members && c.config.verify) {
            for (const u of msg.new_chat_members) {
              if (!u.is_bot) await this.startVerify({ chatId: chat.id, chatTitle: chat.title, user: u, type: 'join' });
            }
          }
          if (c.config.serviceCleanup) {
            await this.tryApi('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
          }
          return;
        }
      }
      const text = msg.text || '';
      const m = text.match(/^\/([a-zA-Z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
      if (m) { await this.handleCommand(msg, m[1].toLowerCase(), (m[2] || '').trim()); return; }
      if (isGroup) await this.handleLinkGuard(msg, this.chat(chat.id, chat.title));
    }
  }
}

module.exports = { GuardBot, DEFAULT_CONFIG };
