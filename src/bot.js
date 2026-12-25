'use strict';
// tg-group-guard 核心逻辑：与 Telegram API 解耦，api 由外部注入，便于虚拟测试。
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const DEFAULT_CONFIG = {
  verify: true,            // 入群验证总开关
  joinReqVerify: true,     // 入群申请先私聊验证，通过才批准
  welcome: true,           // 验证通过后发欢迎语
  welcomeText: '欢迎 {name} 加入 {group}！',
  welcomeDeleteSec: 60,    // 欢迎语自动删除秒数，0=不删
  expiredPromptDeleteSec: 3600, // 超时永久禁言提示自动删除秒数，0=不删
  serviceCleanup: true,    // 删除入群/退群系统消息
  linkGuard: 'all',        // off | new(入群24h内) | all(全体非管理员)，默认禁止链接
  mentionGuard: 'new',     // 禁止艾特群外用户：off | new(仅新人24h) | all(全体非管理员)
  timeoutSec: 600,         // 验证链接有效秒数（默认10分钟，超时永久禁言，私聊可重新验证解禁）
  report: true,            // .R 举报广告投票
  reportThreshold: 4,      // 同意票达到几票禁言（面板可切 3/4/5/8）
  reportMuteHours: 24,     // 举报成立禁言小时数，0=永久禁言（面板可切）
  evasionLimit: 3,         // 验证中/禁言中退群逃避达到几次拉黑
  keywordGuard: true,      // 广告关键词拦截
  keywords: ['加微信', '微信号', '兼职刷单', '刷单', '赌博', '博彩', '代充', '接码', '引流', '日赚', '躺赚', '免费领取', '私聊赚钱', '投资理财', '内部渠道'],
  forwardGuard: 'new',     // 转发拦截：off | new(新人24h) | all(全体非管理员)
  floodGuard: true,        // 刷屏拦截（10秒5条或同内容连发3条禁言10分钟）
};
const LINK_GUARD_CYCLE = ['off', 'new', 'all'];
const LINK_GUARD_LABEL = { off: '关', new: '新人24h', all: '全体' };
const TIMEOUT_CYCLE = [60, 120, 300, 600];
const REPORT_THRESHOLD_CYCLE = [3, 4, 5, 8];
const REPORT_MUTE_CYCLE = [24, 168, 720, 0]; // 24小时/7天/30天/永久
const muteLabel = h => h === 0 ? '永久' : h >= 24 && h % 24 === 0 ? `${h / 24} 天` : `${h} 小时`;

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
  constructor({ api, dataDir, ownerId = null, log = console.log, rng = Math.random,
                publicBaseUrl = '', turnstileSitekey = '', turnstileSecret = '', fetchImpl = fetch }) {
    this.api = api;
    this.dataDir = dataDir;
    this.ownerId = ownerId ? Number(ownerId) : null;
    this.log = log;
    this.rng = rng;
    this.publicBaseUrl = String(publicBaseUrl || '').replace(/\/+$/, '');
    this.turnstileSitekey = turnstileSitekey || '';
    this.turnstileSecret = turnstileSecret || '';
    this.fetchImpl = fetchImpl;
    this.me = null;
    this.timers = new Map();
    this.reportTimers = new Map();
    this.adminCache = new Map();
    this.flood = new Map(); // chatId:userId -> [{t, text}] // chatId:userId -> {admin, exp}
    this.state = { offset: 0, chats: {}, pending: {}, reports: {}, events: [] };
    this._saveTimer = null;
  }

  // ---------- 持久化 ----------
  stateFile() { return path.join(this.dataDir, 'data.json'); }
  load() {
    try {
      const raw = fs.readFileSync(this.stateFile(), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') this.state = { offset: 0, chats: {}, pending: {}, reports: {}, events: [], ...parsed };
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
        stats: { joined: 0, passed: 0, failed: 0, linkDeleted: 0, reportedMuted: 0 },
        joinedAt: {}, strikes: {}, users: {}, members: {},
      };
    }
    if (title) this.state.chats[key].title = title;
    const c = this.state.chats[key];
    c.config = { ...DEFAULT_CONFIG, ...c.config };
    c.users = c.users || {};
    c.members = c.members || {}; // username(小写) -> userId，见过发言/入群的成员
    c.stats = { joined: 0, passed: 0, failed: 0, linkDeleted: 0, reportedMuted: 0, ...c.stats };
    return c;
  }

  // ---------- 工具 ----------
  async tryApi(method, params) {
    try { return await this.api(method, params); }
    catch (e) { this.log(`[api] ${method} 失败: ${e.message}`); return null; }
  }
  logEvent(chatId, type, user, detail = '', extra = {}) {
    this.state.events = this.state.events || [];
    this.state.events.push({
      t: Date.now(), chatId, type,
      userId: user?.id ?? null, userName: user ? displayName(user) : '',
      username: user?.username || this.state.chats[String(chatId)]?.users?.[String(user?.id)]?.username || '',
      detail, ...extra,
    });
    if (this.state.events.length > 1000) this.state.events.splice(0, this.state.events.length - 1000);
    this.save();
  }
  userRecord(c, user) {
    const uid = String(user.id);
    if (!c.users[uid]) c.users[uid] = { id: user.id, joinCount: 0, passCount: 0, leaveCount: 0, evadeCount: 0, mutedUntil: 0 };
    const r = c.users[uid];
    r.name = displayName(user);
    if (user.username) r.username = user.username;
    return r;
  }
  recordMember(c, user) {
    if (user?.username) c.members[user.username.toLowerCase()] = user.id;
    if (user?.id) this.userRecord(c, user);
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

  webConfigured() {
    return !!(this.publicBaseUrl && this.turnstileSitekey && this.turnstileSecret);
  }
  newToken(bytes = 18) { return crypto.randomBytes(bytes).toString('base64url'); }
  findPendingBy(field, token) {
    if (!token) return null;
    for (const [key, p] of Object.entries(this.state.pending)) {
      if (p[field] && p[field] === token) return { key, p };
    }
    return null;
  }
  webVerifyUrl(p) { return `${this.publicBaseUrl}/guard/verify?t=${encodeURIComponent(p.webToken)}`; }

  // ---------- 验证流程 ----------
  async startVerify({ chatId, chatTitle, user, type, userChatId }) {
    const c = this.chat(chatId, chatTitle);
    const key = `${chatId}:${user.id}`;
    if (this.state.pending[key]) return; // 已在验证中，去重
    if (!this.webConfigured()) {
      // 只支持 CF Turnstile 网站验证；未配置时不做验证，避免把新人锁死
      this.log('[verify] Turnstile 未配置（PUBLIC_BASE_URL/TURNSTILE_SITEKEY/TURNSTILE_SECRET），跳过入群验证');
      return;
    }
    const p = {
      chatId, chatTitle: chatTitle || c.title, userId: user.id,
      userName: displayName(user), type, userChatId: userChatId || null,
      startToken: this.newToken(12), webToken: this.newToken(24), dmChatId: null,
      messageId: null, verifyChatId: null,
      expiresAt: Date.now() + c.config.timeoutSec * 1000,
    };
    this.state.pending[key] = p;
    c.stats.joined++;
    const rec = this.userRecord(c, user);
    rec.joinedAt = Date.now(); rec.verifiedAt = null; rec.inGroup = true; rec.lastLeaveAt = 0;
    this.logEvent(chatId, type === 'join' ? 'join' : 'join_request', user,
      type === 'join' ? '入群，等待网站验证' : '提交入群申请，等待网站验证');
    this.save();

    if (type === 'join') {
      await this.tryApi('restrictChatMember', { chat_id: chatId, user_id: user.id, permissions: RESTRICTED });
      const msg = await this.tryApi('sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: `${mention(user)} 欢迎加入！你已被禁言，请点击下方按钮<b>私聊机器人</b>完成网站验证，通过后解除禁言。验证链接 <b>${Math.round(c.config.timeoutSec / 60)} 分钟</b>内有效；超时未通过将永久禁言，之后私聊机器人重新验证仍可解禁。`,
        reply_markup: { inline_keyboard: [[{
          text: '👉 点我私聊验证',
          url: `https://t.me/${this.me?.username || ''}?start=v_${p.startToken}`,
        }]] },
      });
      if (msg) { p.messageId = msg.message_id; p.verifyChatId = chatId; }
    } else { // request：私聊验证
      const msg = await this.tryApi('sendMessage', {
        chat_id: userChatId, parse_mode: 'HTML',
        text: `你申请加入「<b>${esc(chatTitle || c.title)}</b>」，请在 <b>${c.config.timeoutSec} 秒</b>内完成网站验证，通过后自动批准。`,
        reply_markup: { inline_keyboard: [[{ text: '🌐 打开网页验证', url: this.webVerifyUrl(p) }]] },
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
  scheduleExpiredPromptDelete(key) {
    const p = this.state.pending[key];
    if (!p || !p.messageId || !p.verifyChatId) return;
    const c = this.chat(p.chatId, p.chatTitle);
    const sec = c.config.expiredPromptDeleteSec;
    if (!sec) return;
    const remainMs = Math.max(0, (p.expiredAt || Date.now()) + sec * 1000 - Date.now());
    setTimeout(() => {
      const cur = this.state.pending[key];
      if (cur && cur.expired && cur.messageId === p.messageId) {
        this.tryApi('deleteMessage', { chat_id: p.verifyChatId, message_id: p.messageId });
        cur.messageId = null;
        this.save();
      }
    }, remainMs).unref?.();
  }
  // 重新生成验证链接（旧链接立即作废），新链接重新计时
  regenVerify(key) {
    const p = this.state.pending[key];
    if (!p) return null;
    const c = this.chat(p.chatId, p.chatTitle);
    p.startToken = this.newToken(12);
    p.webToken = this.newToken(24);
    p.expiresAt = Date.now() + c.config.timeoutSec * 1000;
    p.expired = false;
    this.save();
    this.armTimer(key);
    return p;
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
    const c = this.chat(p.chatId, p.chatTitle);
    if (!passed && p.type === 'join') {
      // 超时未验证：永久禁言（不踢不拉黑），保留记录，私聊机器人重新验证可解禁
      if (!p.expired) {
        c.stats.failed++;
        this.logEvent(p.chatId, 'verify_fail', { id: p.userId, first_name: p.userName },
          `${reason}，已永久禁言（私聊机器人重新验证可解禁）`);
      }
      p.expired = true;
      p.expiredAt = Date.now();
      const rec2 = this.userRecord(c, { id: p.userId, first_name: p.userName });
      rec2.mutedUntil = Date.now() + 366 * 86400000;
      await this.tryApi('restrictChatMember', {
        chat_id: p.chatId, user_id: p.userId, permissions: RESTRICTED,
      });
      if (p.messageId && p.verifyChatId) {
        await this.tryApi('editMessageText', {
          chat_id: p.verifyChatId, message_id: p.messageId, parse_mode: 'HTML',
          text: `<a href="tg://user?id=${p.userId}">${esc(p.userName)}</a> 验证链接已过期，已永久禁言。想解禁请点击下方按钮<b>私聊机器人</b>重新生成验证链接。`,
          reply_markup: { inline_keyboard: [[{
            text: '👉 私聊机器人重新验证',
            url: `https://t.me/${this.me?.username || ''}?start=v_${p.startToken}`,
          }]] },
        });
      }
      if (p.dmChatId) {
        await this.tryApi('sendMessage', {
          chat_id: p.dmChatId, text: '验证链接已过期，你已被永久禁言。发送 /start 可重新生成验证链接，通过后解禁。',
        });
      }
      this.log(`[verify] ${p.userName}(${p.userId}) 在 ${p.chatId} ${reason}，永久禁言`);
      this.save();
      this.scheduleExpiredPromptDelete(key);
      return;
    }
    delete this.state.pending[key];
    if (p.messageId && p.verifyChatId) {
      await this.tryApi('deleteMessage', { chat_id: p.verifyChatId, message_id: p.messageId });
    }
    const rec = this.userRecord(c, { id: p.userId, first_name: p.userName });
    if (passed) {
      c.stats.passed++;
      c.joinedAt[String(p.userId)] = Date.now();
      rec.verifiedAt = Date.now();
      rec.mutedUntil = 0;
      rec.inGroup = true; rec.lastLeaveAt = 0;
      rec.passCount = (rec.passCount || 0) + 1;
      if (p.verifyInfo) Object.assign(rec, p.verifyInfo);
      this.logEvent(p.chatId, 'verify_pass', { id: p.userId, first_name: p.userName },
        p.type === 'join' ? '网站验证通过，已解除禁言' : '网站验证通过，已批准入群',
        p.verifyInfo ? { ip: p.verifyInfo.lastIp || '', country: p.verifyInfo.ipCountry || '' } : {});
      if (p.type === 'join') {
        await this.tryApi('restrictChatMember', { chat_id: p.chatId, user_id: p.userId, permissions: UNRESTRICTED });
        if (p.dmChatId) {
          await this.tryApi('sendMessage', {
            chat_id: p.dmChatId, parse_mode: 'HTML',
            text: `✅ 验证通过，你在「<b>${esc(p.chatTitle || c.title)}</b>」的禁言已解除，可以正常发言了。`,
          });
        }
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
      this.logEvent(p.chatId, 'verify_fail', { id: p.userId, first_name: p.userName },
        `${reason}，已拒绝入群申请`);
      {
        await this.tryApi('declineChatJoinRequest', { chat_id: p.chatId, user_id: p.userId });
        await this.tryApi('sendMessage', {
          chat_id: p.verifyChatId, text: `验证未通过（${reason}），入群申请已被拒绝。`,
        });
        this.log(`[verify] ${p.userName}(${p.userId}) 申请加入 ${p.chatId} ${reason}，已拒绝`);
      }
    }
    if (passed && p.verifyInfo?.lastIp && this.ownerId) {
      const same = Object.values(c.users).filter(r =>
        String(r.id) !== String(p.userId) && r.lastIp === p.verifyInfo.lastIp);
      if (same.length) {
        const names = same.map(r => `${r.name || r.id}(${r.id})${r.mutedUntil > Date.now() ? '·禁言中' : ''}`).join('、');
        this.logEvent(p.chatId, 'same_ip', { id: p.userId, first_name: p.userName },
          `验证 IP 与 ${names} 相同`, { ip: p.verifyInfo.lastIp });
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
  // 网站验证提交（仅 CF Turnstile），http-server 调用
  async submitWebVerify(webToken, { turnstileToken = '', ip = '', country = '', ua = '', client = null } = {}) {
    const found = this.findPendingBy('webToken', webToken);
    if (!found) return { ok: false, status: 404, error: '验证链接已失效，请回群里重新加入或联系管理员。' };
    const { key, p } = found;
    if (p.expiresAt <= Date.now()) {
      await this.finishVerify(key, false, '超时未验证');
      return { ok: false, status: 410, expired: true, error: '验证链接已过期，请点击下方按钮重新生成。' };
    }
    if (turnstileToken) {
      let data = null;
      try {
        const body = new URLSearchParams({
          secret: this.turnstileSecret, response: turnstileToken,
          ...(ip ? { remoteip: ip } : {}),
        });
        const res = await this.fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
          method: 'POST', body, signal: AbortSignal.timeout(10000),
        });
        data = await res.json().catch(() => null);
      } catch (e) { this.log('[turnstile] siteverify 失败:', e.message); }
      if (data?.success) {
        p.verifyInfo = {
          lastIp: ip || '', ipCountry: country || '', ua: String(ua || '').slice(0, 200),
          lang: client?.lang || '', tz: client?.tz || '', platform: client?.platform || '',
          screen: client?.screen || '', ipCity: '', ipRegion: '', ipIsp: '',
        };
        // IP 归属地尽力查，查不到不影响验证
        if (ip && !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1)/.test(ip)) {
          try {
            const gr = await this.fetchImpl(
              `http://ip-api.com/json/${encodeURIComponent(ip)}?lang=zh-CN&fields=status,country,regionName,city,isp`,
              { signal: AbortSignal.timeout(3000) });
            const g = await gr.json().catch(() => null);
            if (g?.status === 'success') {
              p.verifyInfo.ipCountry = p.verifyInfo.ipCountry || g.country || '';
              p.verifyInfo.ipRegion = g.regionName || '';
              p.verifyInfo.ipCity = g.city || '';
              p.verifyInfo.ipIsp = g.isp || '';
            }
          } catch { /* 忽略 */ }
        }
        await this.finishVerify(key, true);
        return { ok: true };
      }
      return { ok: false, status: 403, error: '人机验证未通过，请刷新页面重试。' };
    }
    return { ok: false, status: 400, error: '缺少验证信息。' };
  }
  // 网页端重新生成验证链接
  regenWebVerify(webToken) {
    const found = this.findPendingBy('webToken', webToken);
    if (!found) return { ok: false, status: 404, error: '验证链接已失效，请私聊机器人重新验证。' };
    const p = this.regenVerify(found.key);
    return { ok: true, url: this.webVerifyUrl(p) };
  }
  // 退群处理：验证中/禁言中退群算逃避，累计达上限拉黑；禁言未到期重进继续禁言
  async handleLeave(chat, user) {
    const c = this.chat(chat.id, chat.title);
    const rec = this.userRecord(c, user);
    if (rec.lastLeaveAt && Date.now() - rec.lastLeaveAt < 15000) return; // chat_member 与系统消息去重
    rec.lastLeaveAt = Date.now();
    rec.inGroup = false;
    rec.leaveCount = (rec.leaveCount || 0) + 1;
    const key = `${chat.id}:${user.id}`;
    const pending = this.state.pending[key];
    const muted = rec.mutedUntil && rec.mutedUntil > Date.now();
    if (pending || muted) {
      rec.evadeCount = (rec.evadeCount || 0) + 1;
      if (pending) {
        this.clearTimer(key);
        delete this.state.pending[key];
        if (pending.messageId && pending.verifyChatId) {
          await this.tryApi('deleteMessage', { chat_id: pending.verifyChatId, message_id: pending.messageId });
        }
      }
      this.logEvent(chat.id, 'evade_leave', user,
        `${pending ? '验证中' : '禁言中'}退群逃避（第 ${rec.evadeCount} 次）`);
      if (rec.evadeCount >= c.config.evasionLimit) {
        await this.tryApi('banChatMember', { chat_id: chat.id, user_id: user.id });
        this.logEvent(chat.id, 'evade_ban', user,
          `多次退群逃避验证/禁言（${rec.evadeCount} 次），已拉入黑名单`);
      }
    } else {
      this.logEvent(chat.id, 'leave', user, '退出群聊');
    }
    this.save();
  }
  // 重启后恢复未完成的验证
  async recoverPending() {
    for (const id of Object.keys(this.state.reports || {})) {
      const r = this.state.reports[id];
      if (r.expiresAt <= Date.now()) await this.expireReport(id);
      else this.armReportTimer(id);
    }
    for (const key of Object.keys(this.state.pending)) {
      const p = this.state.pending[key];
      if (p.expired) { this.scheduleExpiredPromptDelete(key); continue; } // 永久禁言中，等用户私聊重新验证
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
      `入群验证：${on(cfg.verify)}（私聊+CF网站验证）`,
      `申请验证：${on(cfg.joinReqVerify)}`,
      `欢迎语：${on(cfg.welcome)}`,
      `清理系统消息：${on(cfg.serviceCleanup)}`,
      `链接拦截：${LINK_GUARD_LABEL[cfg.linkGuard]}`,
      `举报广告：${on(cfg.report)}（同意 ${cfg.reportThreshold} 票${cfg.reportMuteHours === 0 ? '永久禁言' : `禁言 ${muteLabel(cfg.reportMuteHours)}`}，回复广告发 .r）`,
      `禁止艾特群外用户：${LINK_GUARD_LABEL[cfg.mentionGuard]}`,
      `关键词拦截：${on(cfg.keywordGuard)}（${(cfg.keywords || []).length} 个词，/addword 词 添加，/delword 词 删除）`,
      `转发拦截：${LINK_GUARD_LABEL[cfg.forwardGuard]} · 刷屏拦截：${on(cfg.floodGuard)}`,
      `验证超时：${cfg.timeoutSec} 秒`,
      '',
      `统计：入群 ${c.stats.joined} · 通过 ${c.stats.passed} · 未通过 ${c.stats.failed} · 删广告链接 ${c.stats.linkDeleted} · 举报禁言 ${c.stats.reportedMuted}`,
      '查日志/用户（含入群IP）：管理员私聊机器人发 <code>/logs</code> 或 <code>/userinfo 用户ID</code>，群里不能查',
      '',
      '改欢迎语：<code>/setwelcome 欢迎 {name} 加入 {group}！</code>',
    ].join('\n');
  }
  panelKeyboard(c, targetChatId = null) {
    const cfg = c.config;
    const btn = (label, action) => ({ text: label,
      callback_data: targetChatId ? `p:${action}:${targetChatId}` : `p:${action}` });
    return { inline_keyboard: [
      [btn(`入群验证 ${cfg.verify ? '✅' : '❌'}`, 'verify'), btn(`申请验证 ${cfg.joinReqVerify ? '✅' : '❌'}`, 'joinreq')],
      [btn(`欢迎语 ${cfg.welcome ? '✅' : '❌'}`, 'welcome'), btn(`清理系统消息 ${cfg.serviceCleanup ? '✅' : '❌'}`, 'service')],
      [btn(`链接拦截：${LINK_GUARD_LABEL[cfg.linkGuard]}`, 'link'), btn(`超时：${cfg.timeoutSec}秒`, 'timeout')],
      [btn(`举报广告 ${cfg.report ? '✅' : '❌'}`, 'report'), btn(`举报阈值：${cfg.reportThreshold}票`, 'reportn')],
      [btn(`禁止艾特群外：${LINK_GUARD_LABEL[cfg.mentionGuard]}`, 'mention'),
       btn(`举报禁言：${muteLabel(cfg.reportMuteHours)}`, 'reportmute')],
      [btn(`关键词 ${cfg.keywordGuard ? '✅' : '❌'}`, 'keyword'),
       btn(`转发拦截：${LINK_GUARD_LABEL[cfg.forwardGuard]}`, 'forward')],
      [btn(`刷屏拦截 ${cfg.floodGuard ? '✅' : '❌'}`, 'flood')],
      [btn('关闭面板', 'close')],
    ] };
  }
  async handlePanelCallback(cb) {
    if (cb.data.startsWith('pchat:')) {
      if (!this.ownerId || Number(cb.from.id) !== Number(this.ownerId)) {
        await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '只有管理员能用', show_alert: true });
        return;
      }
      const targetId = Number(cb.data.slice(6));
      const c = this.chat(targetId);
      await this.tryApi('editMessageText', {
        chat_id: cb.message.chat.id, message_id: cb.message.message_id, parse_mode: 'HTML',
        text: this.panelText(c), reply_markup: this.panelKeyboard(c, targetId),
      });
      await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id });
      return;
    }
    const parts = cb.data.slice(2).split(':');
    const action0 = parts[0];
    const chatId = parts[1] ? Number(parts[1]) : cb.message.chat.id;
    const c = this.chat(chatId, cb.message.chat.title);
    if (!(await this.isAdmin(chatId, cb.from.id))) {
      await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '只有群管理员可以改设置', show_alert: true });
      return;
    }
    const action = action0;
    const cfg = c.config;
    if (action === 'close') {
      await this.tryApi('deleteMessage', { chat_id: cb.message.chat.id, message_id: cb.message.message_id });
      await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id });
      return;
    }
    if (action === 'verify') cfg.verify = !cfg.verify;
    else if (action === 'joinreq') cfg.joinReqVerify = !cfg.joinReqVerify;
    else if (action === 'welcome') cfg.welcome = !cfg.welcome;
    else if (action === 'service') cfg.serviceCleanup = !cfg.serviceCleanup;
    else if (action === 'link') cfg.linkGuard = LINK_GUARD_CYCLE[(LINK_GUARD_CYCLE.indexOf(cfg.linkGuard) + 1) % LINK_GUARD_CYCLE.length];
    else if (action === 'report') cfg.report = !cfg.report;
    else if (action === 'reportn') {
      const i = REPORT_THRESHOLD_CYCLE.indexOf(cfg.reportThreshold);
      cfg.reportThreshold = REPORT_THRESHOLD_CYCLE[(i + 1) % REPORT_THRESHOLD_CYCLE.length];
    }
    else if (action === 'reportmute') {
      const i = REPORT_MUTE_CYCLE.indexOf(cfg.reportMuteHours);
      cfg.reportMuteHours = REPORT_MUTE_CYCLE[(i + 1) % REPORT_MUTE_CYCLE.length];
    }
    else if (action === 'keyword') cfg.keywordGuard = !cfg.keywordGuard;
    else if (action === 'forward') cfg.forwardGuard = LINK_GUARD_CYCLE[(LINK_GUARD_CYCLE.indexOf(cfg.forwardGuard) + 1) % LINK_GUARD_CYCLE.length];
    else if (action === 'flood') cfg.floodGuard = !cfg.floodGuard;
    else if (action === 'mention') cfg.mentionGuard = LINK_GUARD_CYCLE[(LINK_GUARD_CYCLE.indexOf(cfg.mentionGuard) + 1) % LINK_GUARD_CYCLE.length];
    else if (action === 'timeout') {
      const i = TIMEOUT_CYCLE.indexOf(cfg.timeoutSec);
      cfg.timeoutSec = TIMEOUT_CYCLE[(i + 1) % TIMEOUT_CYCLE.length];
    }
    this.save();
    await this.tryApi('editMessageText', {
      chat_id: cb.message.chat.id, message_id: cb.message.message_id, parse_mode: 'HTML',
      text: this.panelText(c),
      reply_markup: this.panelKeyboard(c, parts[1] ? chatId : null),
    });
    await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '已保存' });
  }


  // ---------- .R 举报广告投票 ----------
  reportText(r) {
    return [
      `🚨 <b>广告举报</b>：<a href="tg://user?id=${r.targetId}">${esc(r.targetName)}</a> 的消息被举报为广告。`,
      `同意禁言 <b>${r.yes.length}/${r.threshold}</b> 票 · 不是广告 <b>${r.no.length}/${r.threshold}</b> 票`,
      `同意达到 ${r.threshold} 票将${r.muteHours === 0 ? '永久禁言' : `禁言 ${muteLabel(r.muteHours)}`}并删除该消息；10 分钟内有效，每人一票可改票。`,
    ].join('\n');
  }
  reportKeyboard(r) {
    return { inline_keyboard: [[
      { text: `✅ 同意禁言 (${r.yes.length}/${r.threshold})`, callback_data: `r:${r.id}:yes` },
      { text: `❌ 不是广告 (${r.no.length}/${r.threshold})`, callback_data: `r:${r.id}:no` },
    ]] };
  }
  armReportTimer(id) {
    const old = this.reportTimers.get(id);
    if (old) clearTimeout(old);
    const r = this.state.reports[id];
    if (!r) return;
    this.reportTimers.set(id, setTimeout(() => {
      this.expireReport(id).catch(e => this.log('[report]', e.message));
    }, Math.max(0, r.expiresAt - Date.now())));
  }
  userTag(chatId, id, name = '', username = '') {
    const rec = this.state.chats[String(chatId)]?.users?.[String(id)] || {};
    const un = username || rec.username || '';
    return `${name || rec.name || id}${un ? ` @${un}` : ''} (${id})`;
  }
  voterList(r, ids) {
    return ids.map(id => {
      const v = (r.voters || {})[String(id)] || {};
      return this.userTag(r.chatId, id, v.name, v.username);
    }).join('、') || '无';
  }
  async createReport(msg) {
    const chat = msg.chat;
    const c = this.chat(chat.id, chat.title);
    const targetMsg = msg.reply_to_message;
    const target = targetMsg?.from;
    await this.tryApi('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
    if (!c.config.report || !target || target.is_bot) return;
    if (target.id === msg.from.id) return;
    if (this.state.pending[`${chat.id}:${msg.from.id}`]) return; // 未验证完不能举报
    if (await this.isAdmin(chat.id, target.id)) {
      const warn = await this.tryApi('sendMessage', { chat_id: chat.id, text: '管理员的消息不能被举报。' });
      if (warn) setTimeout(() => this.tryApi('deleteMessage', { chat_id: chat.id, message_id: warn.message_id }), 10000);
      return;
    }
    const dup = Object.values(this.state.reports || {})
      .find(r => r.chatId === chat.id && r.targetMsgId === targetMsg.message_id);
    if (dup) return; // 同一条消息已有进行中的举报
    const r = {
      id: this.newToken(9), chatId: chat.id, chatTitle: chat.title,
      targetId: target.id, targetName: displayName(target), targetUsername: target.username || '',
      targetMsgId: targetMsg.message_id,
      reporterId: msg.from.id, reporterName: displayName(msg.from), reporterUsername: msg.from.username || '',
      voters: { [String(msg.from.id)]: { name: displayName(msg.from), username: msg.from.username || '' } },
      yes: [msg.from.id], no: [],
      threshold: c.config.reportThreshold, muteHours: c.config.reportMuteHours,
      voteMsgId: null, expiresAt: Date.now() + 10 * 60 * 1000,
    };
    this.state.reports[r.id] = r;
    this.logEvent(chat.id, 'report', target, `被举报广告，举报人 ${this.userTag(chat.id, msg.from.id, displayName(msg.from), msg.from.username)}，投票开始`);
    const voteMsg = await this.tryApi('sendMessage', {
      chat_id: chat.id, parse_mode: 'HTML', text: this.reportText(r),
      reply_to_message_id: targetMsg.message_id, reply_markup: this.reportKeyboard(r),
    });
    if (voteMsg) r.voteMsgId = voteMsg.message_id;
    this.save();
    this.armReportTimer(r.id);
    // 举报人本身是管理员：直接成立
    if (await this.isAdmin(chat.id, msg.from.id)) await this.muteByReport(r.id, '管理员举报');
  }
  async muteByReport(id, how = '投票达到阈值') {
    const r = this.state.reports[id];
    if (!r) return;
    const t = this.reportTimers.get(id); if (t) clearTimeout(t);
    delete this.state.reports[id];
    const c = this.chat(r.chatId, r.chatTitle);
    c.stats.reportedMuted++;
    this.userRecord(c, { id: r.targetId, first_name: r.targetName }).mutedUntil =
      r.muteHours === 0 ? Date.now() + 366 * 86400000 : Date.now() + r.muteHours * 3600 * 1000;
    await this.tryApi('restrictChatMember', {
      chat_id: r.chatId, user_id: r.targetId, permissions: RESTRICTED,
      ...(r.muteHours === 0 ? {} : { until_date: Math.floor(Date.now() / 1000) + r.muteHours * 3600 }),
    });
    await this.tryApi('deleteMessage', { chat_id: r.chatId, message_id: r.targetMsgId });
    if (r.voteMsgId) {
      await this.tryApi('editMessageText', {
        chat_id: r.chatId, message_id: r.voteMsgId, parse_mode: 'HTML',
        text: `🚨 举报成立（${how}）：<a href="tg://user?id=${r.targetId}">${esc(r.targetName)}</a> 已${r.muteHours === 0 ? '永久禁言' : `禁言 ${muteLabel(r.muteHours)}`}，广告消息已删除。`,
      });
    }
    this.logEvent(r.chatId, 'report_mute',
      { id: r.targetId, first_name: r.targetName, username: r.targetUsername },
      `举报成立被封禁（${how}，${r.muteHours === 0 ? '永久禁言' : `禁言 ${muteLabel(r.muteHours)}`}）；举报人 ${this.userTag(r.chatId, r.reporterId, r.reporterName, r.reporterUsername)}；同意 ${r.yes.length} 票：${this.voterList(r, r.yes)}；反对 ${r.no.length} 票：${this.voterList(r, r.no)}`);
    this.save();
  }
  async cancelReport(id, how) {
    const r = this.state.reports[id];
    if (!r) return;
    const t = this.reportTimers.get(id); if (t) clearTimeout(t);
    delete this.state.reports[id];
    if (r.voteMsgId) {
      await this.tryApi('editMessageText', {
        chat_id: r.chatId, message_id: r.voteMsgId, parse_mode: 'HTML',
        text: `举报已取消（${how}）：<a href="tg://user?id=${r.targetId}">${esc(r.targetName)}</a> 的消息保留。`,
      });
    }
    this.logEvent(r.chatId, 'report_cancel',
      { id: r.targetId, first_name: r.targetName, username: r.targetUsername },
      `举报取消（${how}）；举报人 ${this.userTag(r.chatId, r.reporterId, r.reporterName, r.reporterUsername)}；同意 ${r.yes.length} 票：${this.voterList(r, r.yes)}；反对 ${r.no.length} 票：${this.voterList(r, r.no)}`);
    this.save();
  }
  async expireReport(id) {
    const r = this.state.reports[id];
    if (!r) return;
    await this.cancelReport(id, `投票超时，同意 ${r.yes.length}/${r.threshold} 票未达阈值`);
  }
  async handleReportCallback(cb) {
    const [, id, vote] = cb.data.split(':');
    const r = this.state.reports[id];
    if (!r) {
      await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '这轮举报已结束', show_alert: true });
      return;
    }
    if (cb.from.id === r.targetId || cb.from.is_bot) {
      await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '被举报人不能投票', show_alert: true });
      return;
    }
    if (this.state.pending[`${r.chatId}:${cb.from.id}`]) {
      await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: '先完成入群验证再投票', show_alert: true });
      return;
    }
    const admin = await this.isAdmin(r.chatId, cb.from.id);
    r.voters = r.voters || {};
    r.voters[String(cb.from.id)] = { name: displayName(cb.from), username: cb.from.username || '' };
    r.yes = r.yes.filter(u => u !== cb.from.id);
    r.no = r.no.filter(u => u !== cb.from.id);
    (vote === 'yes' ? r.yes : r.no).push(cb.from.id);
    this.save();
    await this.tryApi('answerCallbackQuery', { callback_query_id: cb.id, text: vote === 'yes' ? '已投同意票' : '已投反对票' });
    if (vote === 'yes' && (admin || r.yes.length >= r.threshold)) {
      await this.muteByReport(id, admin ? '管理员同意' : `同意 ${r.yes.length} 票达到阈值`);
      return;
    }
    if (vote === 'no' && (admin || r.no.length >= r.threshold)) {
      await this.cancelReport(id, admin ? '管理员否决' : `反对 ${r.no.length} 票达到阈值`);
      return;
    }
    if (r.voteMsgId) {
      await this.tryApi('editMessageText', {
        chat_id: r.chatId, message_id: r.voteMsgId, parse_mode: 'HTML',
        text: this.reportText(r), reply_markup: this.reportKeyboard(r),
      });
    }
  }

  // ---------- 管理员日志 ----------
  fmtTime(t) {
    if (!t) return '未知';
    return new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  }
  async sendToAdmin(adminId, chatId, text, { groupNote = true } = {}) {
    const dm = await this.tryApi('sendMessage', { chat_id: adminId, parse_mode: 'HTML', text });
    if (dm) {
      if (!groupNote) return; // 私聊查询：群里不发任何消息
      const note = await this.tryApi('sendMessage', { chat_id: chatId, text: '已私发给管理员查看。' });
      if (note) setTimeout(() => this.tryApi('deleteMessage', { chat_id: chatId, message_id: note.message_id }), 10000);
    } else {
      await this.tryApi('sendMessage', {
        chat_id: chatId,
        text: '日志含用户 IP，只私发。管理员请先私聊机器人发 /start，再回来查。',
      });
    }
  }
  async handleLogs(msg, args) {
    const n = Math.min(50, Math.max(1, parseInt(args, 10) || 20));
    const events = (this.state.events || []).filter(e => e.chatId === msg.chat.id).slice(-n).reverse();
    if (!events.length) {
      await this.tryApi('sendMessage', { chat_id: msg.chat.id, text: '本群暂无日志。' });
      return;
    }
    const lines = events.map(e => {
      const ip = e.ip ? ` IP:${e.ip}${e.country ? `(${e.country})` : ''}` : '';
      return `${this.fmtTime(e.t)} ${esc(e.userName)}${e.username ? ` @${esc(e.username)}` : ''}(${e.userId}) ${esc(e.detail)}${ip}`;
    });
    await this.sendToAdmin(msg.from.id, msg.chat.id,
      `📋 <b>${esc(msg.chat.title || '本群')} 最近 ${events.length} 条日志</b>\n\n${lines.join('\n')}`);
  }
  async handleUserInfo(msg, args) {
    const c = this.chat(msg.chat.id, msg.chat.title);
    const target = msg.reply_to_message?.from
      || (args && /^\d+$/.test(args.trim()) ? { id: Number(args.trim()) } : null);
    if (!target) {
      await this.tryApi('sendMessage', { chat_id: msg.chat.id, text: '用法：回复对方消息发 /userinfo，或 /userinfo 用户ID' });
      return;
    }
    const r = c.users[String(target.id)] || {};
    const geo = [r.ipCountry, r.ipRegion, r.ipCity].filter(Boolean).join(' ');
    const lines = [
      `👤 <b>${esc(r.name || displayName(target))}</b>${r.username ? ` @${esc(r.username)}` : ''}（${target.id}）`,
      `当前状态：${r.inGroup === false ? '已退群' : '在群中'}`,
      `入群时间：${this.fmtTime(r.joinedAt || c.joinedAt[String(target.id)])}`,
      `验证通过：${r.verifiedAt ? this.fmtTime(r.verifiedAt) : '未通过/无记录'}`,
      `入群 IP：${r.lastIp || '无记录'}${geo ? `（${esc(geo)}）` : ''}`,
      r.ipIsp ? `运营商：${esc(r.ipIsp)}` : '',
      (r.tz || r.lang) ? `时区/语言：${esc(r.tz || '-')} / ${esc(r.lang || '-')}` : '',
      r.platform ? `设备：${esc(r.platform)}${r.screen ? ` ${esc(r.screen)}` : ''}` : '',
      r.ua ? `UA：${esc(r.ua)}` : '',
      `链接违规次数：${c.strikes[String(target.id)] || 0}`,
      `入群 ${r.joinCount || 0} 次 · 验证通过 ${r.passCount || 0} 次 · 退群 ${r.leaveCount || 0} 次 · 逃避 ${r.evadeCount || 0} 次`,
      (r.mutedUntil && r.mutedUntil > Date.now()) ? `禁言中，到期：${this.fmtTime(r.mutedUntil)}` : '',
    ].filter(Boolean);
    await this.sendToAdmin(msg.from.id, msg.chat.id, lines.join('\n'), { groupNote: !msg.fromPrivate });
  }

  // ---------- 命令 ----------
  async handleCommand(msg, cmd, args) {
    const chat = msg.chat;
    const isGroup = chat.type === 'group' || chat.type === 'supergroup';
    if (!isGroup) {
      if (cmd === 'start' && args.startsWith('v_')) {
        const found = this.findPendingBy('startToken', args.slice(2));
        if (!found) {
          await this.tryApi('sendMessage', { chat_id: chat.id, text: '这个验证链接已失效（可能已超时或已完成）。如仍被禁言，请联系群管理员。' });
          return;
        }
        let { p } = found;
        if (Number(msg.from.id) !== Number(p.userId)) {
          await this.tryApi('sendMessage', { chat_id: chat.id, text: '这不是你的验证链接，请让新入群的成员本人点击。' });
          return;
        }
        if (p.expired || p.expiresAt <= Date.now()) p = this.regenVerify(found.key);
        p.dmChatId = chat.id;
        this.save();
        const remain = Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000));
        await this.tryApi('sendMessage', {
          chat_id: chat.id, parse_mode: 'HTML',
          text: `你正在验证加入「<b>${esc(p.chatTitle || '群聊')}</b>」，请在 <b>${remain} 秒</b>内点击下方按钮完成网站验证，通过后自动解除禁言。`,
          reply_markup: { inline_keyboard: [[{ text: '🌐 打开网页验证', url: this.webVerifyUrl(p) }]] },
        });
        return;
      }
      // 被永久禁言的用户私聊 /start：重新生成验证链接
      if (cmd === 'start' || cmd === 'help') {
        const mine = Object.entries(this.state.pending)
          .find(([, p]) => Number(p.userId) === Number(msg.from.id) && p.type === 'join');
        if (mine) {
          const [key, p0] = mine;
          const p = (p0.expired || p0.expiresAt <= Date.now()) ? this.regenVerify(key) : p0;
          p.dmChatId = chat.id;
          this.save();
          const remain = Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000));
          await this.tryApi('sendMessage', {
            chat_id: chat.id, parse_mode: 'HTML',
            text: `你正在验证加入「<b>${esc(p.chatTitle || '群聊')}</b>」，验证链接已生成，<b>${remain} 秒</b>内有效，过期可再发 /start 刷新。通过后自动解除禁言。`,
            reply_markup: { inline_keyboard: [[{ text: '🌐 打开网页验证', url: this.webVerifyUrl(p) }]] },
          });
          return;
        }
      }
      const isOwner = this.ownerId && Number(msg.from.id) === Number(this.ownerId);
      if (cmd === 'userinfo') {
        // 支持用户 ID 或用户名（@xxx / xxx）
        let targetId = /^\d+$/.test(args.trim()) ? args.trim() : null;
        if (!targetId && args.trim()) {
          const uname = args.trim().replace(/^@/, '').toLowerCase();
          for (const c of Object.values(this.state.chats)) {
            if (c.members && c.members[uname]) { targetId = String(c.members[uname]); break; }
            const hit = Object.entries(c.users || {})
              .find(([, r]) => (r.username || '').toLowerCase() === uname);
            if (hit) { targetId = hit[0]; break; }
          }
        }
        if (!targetId) {
          await this.tryApi('sendMessage', { chat_id: chat.id,
            text: '用法：/userinfo 用户ID 或 /userinfo @用户名（用户名需是 bot 见过的人：入过群或在群里说过话）' });
          return;
        }
        let sent = false;
        for (const [cid, c] of Object.entries(this.state.chats)) {
          if (!c.users[targetId]) continue;
          if (!isOwner && !(await this.isAdmin(Number(cid), msg.from.id))) continue;
          await this.handleUserInfo({
            from: msg.from, fromPrivate: true,
            chat: { id: Number(cid), title: c.title, type: 'supergroup' },
            reply_to_message: { from: { id: Number(targetId) } },
          }, '');
          sent = true;
        }
        if (!sent) {
          await this.tryApi('sendMessage', { chat_id: chat.id,
            text: '没找到这个用户，或你不是他所在群的管理员。只有管理员能在私聊里查询。' });
        }
        return;
      }
      if (cmd === 'logs' && !isOwner) {
        // 群管理员私聊查自己群的日志
        const myChats = [];
        for (const [cid, c] of Object.entries(this.state.chats)) {
          if (await this.isAdmin(Number(cid), msg.from.id)) myChats.push([cid, c]);
        }
        if (!myChats.length) {
          await this.tryApi('sendMessage', { chat_id: chat.id, text: '只有管理员能在私聊里查日志。' });
          return;
        }
        const n = Math.min(50, Math.max(1, parseInt(args, 10) || 20));
        const ids = new Set(myChats.map(([cid]) => Number(cid)));
        const evs = (this.state.events || []).filter(e => ids.has(e.chatId)).slice(-n).reverse();
        const lines = evs.length ? evs.map(e => {
          const title = (this.state.chats[String(e.chatId)] || {}).title || e.chatId;
          const ip = e.ip ? ` IP:${e.ip}${e.country ? `(${e.country})` : ''}` : '';
          return `${this.fmtTime(e.t)} [${esc(title)}] ${esc(e.userName)}${e.username ? ` @${esc(e.username)}` : ''} (${e.userId})：${esc(e.detail)}${ip}`;
        }) : ['暂无日志。'];
        await this.tryApi('sendMessage', { chat_id: chat.id, parse_mode: 'HTML',
          text: `<b>你管理的群最近 ${lines.length} 条日志</b>\n` + lines.join('\n') });
        return;
      }
      if (cmd === 'logs' && isOwner) {
        const n = Math.min(50, Math.max(1, parseInt(args, 10) || 20));
        const evs = (this.state.events || []).slice(-n).reverse();
        const lines = evs.length ? evs.map(e => {
          const title = (this.state.chats[String(e.chatId)] || {}).title || e.chatId;
          const ip = e.ip ? ` IP:${e.ip}${e.country ? `(${e.country})` : ''}` : '';
          return `${this.fmtTime(e.at || e.t)} [${esc(title)}] ${esc(e.userName || e.name)}${e.username ? ` @${esc(e.username)}` : ''} (${e.userId})：${esc(e.detail)}${ip}`;
        }) : ['暂无日志。'];
        await this.tryApi('sendMessage', {
          chat_id: chat.id, parse_mode: 'HTML',
          text: `<b>全部群最近 ${lines.length} 条日志</b>\n` + lines.join('\n'),
        });
        return;
      }
      if ((cmd === 'guard' || cmd === 'settings') && isOwner) {
        const chats = Object.entries(this.state.chats);
        if (!chats.length) {
          await this.tryApi('sendMessage', { chat_id: chat.id, text: '还没有群，先把我拉进群。' });
          return;
        }
        await this.tryApi('sendMessage', { chat_id: chat.id, parse_mode: 'HTML',
          text: '🛡 选择要设置的群：',
          reply_markup: { inline_keyboard: chats.map(([cid, c]) =>
            [{ text: c.title || cid, callback_data: `pchat:${cid}` }]) } });
        return;
      }
      if (['guard', 'settings', 'logs', 'userinfo', 'setwelcome', 'verify', 'kick', 'ban', 'unban', 'mute', 'unmute'].includes(cmd) && !isOwner) {
        await this.tryApi('sendMessage', {
          chat_id: chat.id,
          text: '🛡 我是群聊入群管理机器人。管理功能只有管理员能用；如果你是刚入群的成员，请点群里提示消息的按钮来我这里完成验证。',
        });
        return;
      }
      if (cmd === 'start' || cmd === 'help' || isOwner) {
        await this.tryApi('sendMessage', {
          chat_id: chat.id, parse_mode: 'HTML',
          text: isOwner ? [
            '🛡 <b>管理员模式</b>',
            '',
            '· 群里发 <code>/guard</code> 打开设置面板',
            '· 私聊我 <code>/logs</code> 查日志、<code>/userinfo 用户ID</code> 查入群 IP（群里不能查）',
            '· 私聊我 <code>/logs</code> 查全部群最近日志',
            '· 只有你能把我拉进新群，其他人拉我会自动退出',
            '· 新人入群先禁言，私聊完成 CF 网站验证后放行，10 分钟未通过移出拉黑',
          ].join('\n') : [
            '🛡 我是<b>群聊入群管理机器人</b>。',
            '',
            '如果你刚加入群聊，请点群里提示消息的按钮，在这里完成网站验证，通过后自动解除禁言。',
            '管理功能只有管理员能用。',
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
    const adminCmds = ['guard', 'settings', 'setwelcome', 'verify', 'kick', 'ban', 'unban', 'mute', 'unmute', 'logs', 'userinfo', 'addword', 'delword', 'words'];
    if (!adminCmds.includes(cmd)) return;
    if (!(await this.isAdmin(chat.id, msg.from.id))) {
      await this.tryApi('sendMessage', { chat_id: chat.id, text: '只有群管理员可以用这个命令。' });
      return;
    }
    if (cmd === 'logs' || cmd === 'userinfo') {
      await this.tryApi('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
      const w = await this.tryApi('sendMessage', { chat_id: chat.id,
        text: '🔒 日志和用户信息只能管理员私聊机器人查询：私聊发 /logs 或 /userinfo 用户ID。' });
      if (w) setTimeout(() => this.tryApi('deleteMessage',
        { chat_id: chat.id, message_id: w.message_id }), 8000).unref?.();
      return;
    }
    if (cmd === 'addword' || cmd === 'delword' || cmd === 'words') {
      if (cmd === 'words') {
        await this.tryApi('sendMessage', { chat_id: chat.id,
          text: `关键词（${(c.config.keywords || []).length}）：${(c.config.keywords || []).join('、') || '无'}` });
        return;
      }
      const w = args.trim();
      if (!w) {
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `用法：/${cmd} 关键词` });
        return;
      }
      c.config.keywords = c.config.keywords || [];
      if (cmd === 'addword' && !c.config.keywords.includes(w)) c.config.keywords.push(w);
      if (cmd === 'delword') c.config.keywords = c.config.keywords.filter(x => x !== w);
      this.save();
      await this.tryApi('sendMessage', { chat_id: chat.id,
        text: `${cmd === 'addword' ? '已添加' : '已删除'}关键词「${w}」，现有 ${c.config.keywords.length} 个。` });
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
        this.logEvent(chat.id, 'admin_kick', target, `被管理员 ${this.userTag(chat.id, msg.from.id, displayName(msg.from), msg.from.username)} 移出`);
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已移出 ${displayName(target)}。` });
      } else if (cmd === 'ban') {
        await this.tryApi('banChatMember', { chat_id: chat.id, user_id: target.id });
        this.logEvent(chat.id, 'admin_ban', target, `被管理员 ${this.userTag(chat.id, msg.from.id, displayName(msg.from), msg.from.username)} 封禁`);
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已封禁 ${displayName(target)}。` });
      } else if (cmd === 'unban') {
        await this.tryApi('unbanChatMember', { chat_id: chat.id, user_id: target.id, only_if_banned: true });
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已解封 ${displayName(target)}。` });
      } else if (cmd === 'mute') {
        const mins = Math.min(10080, Math.max(1, parseInt(args, 10) || 60));
        this.userRecord(c, target).mutedUntil = Date.now() + mins * 60 * 1000;
        await this.tryApi('restrictChatMember', {
          chat_id: chat.id, user_id: target.id, permissions: RESTRICTED,
          until_date: Math.floor(Date.now() / 1000) + mins * 60,
        });
        this.logEvent(chat.id, 'admin_mute', target, `被管理员 ${this.userTag(chat.id, msg.from.id, displayName(msg.from), msg.from.username)} 禁言 ${mins} 分钟`);
        await this.tryApi('sendMessage', { chat_id: chat.id, text: `已禁言 ${displayName(target)} ${mins} 分钟。` });
      } else if (cmd === 'unmute') {
        this.userRecord(c, target).mutedUntil = 0;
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
    return /(https?:\/\/|www\.|t\.me\/|(^|\s)([a-z0-9-]+\.)+(com|cn|net|org|top|xyz|cc|vip|shop|site|online|live|app|io|me|tv|info|biz)(\/\S*)?)/i.test(text);
  }
  isNewMember(c, userId) {
    const joined = c.joinedAt[String(userId)];
    return !!joined && Date.now() - joined <= 24 * 3600 * 1000;
  }
  async punishSpam(msg, c, reason) {
    await this.tryApi('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
    const uid = String(msg.from.id);
    c.strikes[uid] = (c.strikes[uid] || 0) + 1;
    this.save();
    if (c.strikes[uid] >= 3) {
      c.strikes[uid] = 0;
      this.userRecord(c, msg.from).mutedUntil = Date.now() + 3600 * 1000;
      await this.tryApi('restrictChatMember', {
        chat_id: msg.chat.id, user_id: msg.from.id, permissions: RESTRICTED,
        until_date: Math.floor(Date.now() / 1000) + 3600,
      });
      const warn = await this.tryApi('sendMessage', {
        chat_id: msg.chat.id, parse_mode: 'HTML',
        text: `${mention(msg.from)} 多次${reason}，已禁言 1 小时。`,
      });
      if (warn) setTimeout(() => this.tryApi('deleteMessage', { chat_id: msg.chat.id, message_id: warn.message_id }), 30000);
    } else {
      const warn = await this.tryApi('sendMessage', {
        chat_id: msg.chat.id, parse_mode: 'HTML',
        text: `${mention(msg.from)} ${reason}，消息已删除（第 ${c.strikes[uid]} 次，满 3 次禁言 1 小时）。`,
      });
      if (warn) setTimeout(() => this.tryApi('deleteMessage', { chat_id: msg.chat.id, message_id: warn.message_id }), 15000);
    }
  }
  async handleLinkGuard(msg, c) {
    if (c.config.linkGuard === 'off' || !msg.from || msg.from.is_bot) return false;
    if (!this.hasLink(msg)) return false;
    if (c.config.linkGuard === 'new' && !this.isNewMember(c, msg.from.id)) return false;
    if (await this.isAdmin(msg.chat.id, msg.from.id)) return false;
    c.stats.linkDeleted++;
    this.logEvent(msg.chat.id, 'link_delete', msg.from, '发广告链接被删除');
    await this.punishSpam(msg, c, '本群禁止发链接');
    return true;
  }
  async handleKeywordGuard(msg, c) {
    if (!c.config.keywordGuard || !msg.from || msg.from.is_bot) return false;
    const raw = (msg.text || msg.caption || '').toLowerCase().replace(/[\s\-_.·・]/g, '');
    if (!raw) return false;
    const hit = (c.config.keywords || []).find(k => k && raw.includes(String(k).toLowerCase().replace(/[\s\-_.·・]/g, '')));
    if (!hit) return false;
    if (await this.isAdmin(msg.chat.id, msg.from.id)) return false;
    this.logEvent(msg.chat.id, 'keyword_delete', msg.from, `发广告关键词「${hit}」被删除`);
    await this.punishSpam(msg, c, '本群禁止广告内容');
    return true;
  }
  async handleForwardGuard(msg, c) {
    if (c.config.forwardGuard === 'off' || !msg.from || msg.from.is_bot) return false;
    if (!msg.forward_origin && !msg.forward_from && !msg.forward_from_chat) return false;
    if (c.config.forwardGuard === 'new' && !this.isNewMember(c, msg.from.id)) return false;
    if (await this.isAdmin(msg.chat.id, msg.from.id)) return false;
    this.logEvent(msg.chat.id, 'forward_delete', msg.from, '转发群外消息被删除');
    await this.punishSpam(msg, c, '本群禁止转发群外消息');
    return true;
  }
  async handleFloodGuard(msg, c) {
    if (!c.config.floodGuard || !msg.from || msg.from.is_bot) return false;
    const key = `${msg.chat.id}:${msg.from.id}`;
    const now = Date.now();
    const text = (msg.text || msg.caption || '').trim();
    const arr = (this.flood.get(key) || []).filter(x => now - x.t < 60000);
    arr.push({ t: now, text });
    this.flood.set(key, arr);
    const recent = arr.filter(x => now - x.t < 10000).length;
    const dup = text ? arr.filter(x => x.text === text).length : 0;
    if (recent < 6 && dup < 3) return false;
    if (await this.isAdmin(msg.chat.id, msg.from.id)) return false;
    this.flood.set(key, []);
    await this.tryApi('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
    this.userRecord(c, msg.from).mutedUntil = now + 10 * 60000;
    await this.tryApi('restrictChatMember', {
      chat_id: msg.chat.id, user_id: msg.from.id, permissions: RESTRICTED,
      until_date: Math.floor(now / 1000) + 600,
    });
    this.logEvent(msg.chat.id, 'flood_mute', msg.from,
      `刷屏（10秒${recent}条${dup >= 3 ? '，同内容连发' : ''}）禁言10分钟`);
    const warn = await this.tryApi('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML',
      text: `🔇 ${mention(msg.from)} 刷屏已被禁言 10 分钟。` });
    if (warn) setTimeout(() => this.tryApi('deleteMessage',
      { chat_id: msg.chat.id, message_id: warn.message_id }), 15000).unref?.();
    this.save();
    return true;
  }
  // 禁止艾特不在群里的用户（广告号常 @ 群外账号/频道引流）
  async handleMentionGuard(msg, c) {
    if (c.config.mentionGuard === 'off' || !msg.from || msg.from.is_bot) return false;
    const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
    const text = msg.text || msg.caption || '';
    const mentions = entities.filter(e => e.type === 'mention' || e.type === 'text_mention');
    // t.me/xxx 也算艾特群外账号（链接拦截已处理新人发链接，这里兜全体模式）
    const tme = [...text.matchAll(/t\.me\/([A-Za-z0-9_]{4,})/gi)].map(m => m[1]);
    if (!mentions.length && !tme.length) return false;
    if (c.config.mentionGuard === 'new' && !this.isNewMember(c, msg.from.id)) return false;
    if (await this.isAdmin(msg.chat.id, msg.from.id)) return false;
    // 先刷新管理员名单，避免误伤艾特管理员
    const admins = await this.tryApi('getChatAdministrators', { chat_id: msg.chat.id });
    if (Array.isArray(admins)) for (const a of admins) this.recordMember(c, a.user);
    const known = name => {
      const n = String(name).toLowerCase();
      return n === (this.me?.username || '').toLowerCase() || !!c.members[n];
    };
    let outsider = null;
    for (const e of mentions) {
      if (e.type === 'text_mention' && e.user) {
        const m = await this.tryApi('getChatMember', { chat_id: msg.chat.id, user_id: e.user.id });
        if (!m || ['left', 'kicked'].includes(m.status)) { outsider = displayName(e.user); break; }
        this.recordMember(c, e.user);
      } else if (e.type === 'mention') {
        const name = text.slice(e.offset + 1, e.offset + e.length);
        if (!known(name)) { outsider = '@' + name; break; }
      }
    }
    if (!outsider) {
      for (const name of tme) {
        if (!['joinchat', 'addstickers', 'share'].includes(name.toLowerCase()) && !known(name)) {
          outsider = '@' + name; break;
        }
      }
    }
    if (!outsider) return false;
    this.logEvent(msg.chat.id, 'mention_delete', msg.from, `艾特群外用户 ${outsider} 被删除`);
    await this.punishSpam(msg, c, `不能艾特不在本群的用户（${outsider}）`);
    return true;
  }

  // ---------- update 入口 ----------
  async handleUpdate(update) {
    if (update.chat_member) {
      const cm = update.chat_member;
      const chat = cm.chat;
      if (chat.type !== 'group' && chat.type !== 'supergroup') return;
      const c = this.chat(chat.id, chat.title);
      const user = cm.new_chat_member.user;
      if (cm.new_chat_member.status !== 'left' && cm.new_chat_member.status !== 'kicked') {
        this.recordMember(c, user);
      }
      const wasOut = ['left', 'kicked'].includes(cm.old_chat_member.status);
      const nowIn = cm.new_chat_member.status === 'member';
      const wasIn = ['member', 'restricted', 'administrator', 'creator'].includes(cm.old_chat_member.status);
      if (wasIn && cm.new_chat_member.status === 'left' && !user.is_bot) {
        await this.handleLeave(chat, user);
        return;
      }
      if (wasOut && nowIn && !user.is_bot) {
        const rec = this.userRecord(c, user);
        rec.joinCount = (rec.joinCount || 0) + 1;
        this.save();
        if (rec.mutedUntil && rec.mutedUntil > Date.now()) {
          // 禁言未到期就退群重进：禁言继续，不给刷掉
          await this.tryApi('restrictChatMember', {
            chat_id: chat.id, user_id: user.id, permissions: RESTRICTED,
            until_date: Math.floor(rec.mutedUntil / 1000),
          });
          const remainMin = Math.ceil((rec.mutedUntil - Date.now()) / 60000);
          await this.tryApi('sendMessage', {
            chat_id: chat.id, parse_mode: 'HTML',
            text: `${mention(user)} 你此前的禁言还没到期（还剩约 ${remainMin} 分钟），退群重进禁言继续。`,
          });
          this.logEvent(chat.id, 'rejoin_muted', user, `禁言未到期退群重进，恢复禁言（还剩约 ${remainMin} 分钟）`);
          return;
        }
        // 多次进出也一样：每次入群都要重新验证，不因以前通过过而放行
        if (c.config.verify) {
          await this.startVerify({ chatId: chat.id, chatTitle: chat.title, user, type: 'join' });
        }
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
        const adder = cm.from;
        if (this.ownerId && adder && Number(adder.id) !== Number(this.ownerId)) {
          await this.tryApi('sendMessage', {
            chat_id: chat.id,
            text: '🛡 只有机器人管理员才能把我拉进群聊，我先退出了。',
          });
          await this.tryApi('leaveChat', { chat_id: chat.id });
          this.log(`[guard] ${adder.first_name || adder.id} 试图拉我进 ${chat.title || chat.id}，已自动退出`);
          return;
        }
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
      if (cb.data?.startsWith('p:') || cb.data?.startsWith('pchat:')) { await this.handlePanelCallback(cb); return; }
      if (cb.data?.startsWith('r:')) { await this.handleReportCallback(cb); return; }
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
          if (msg.left_chat_member && !msg.left_chat_member.is_bot) {
            await this.handleLeave(chat, msg.left_chat_member);
          }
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
      if (isGroup && msg.reply_to_message && /^\s*(\.r|\/r|\/report|举报)\s*$/i.test(text)) {
        await this.createReport(msg);
        return;
      }
      const m = text.match(/^\/([a-zA-Z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
      if (m) { await this.handleCommand(msg, m[1].toLowerCase(), (m[2] || '').trim()); return; }
      if (isGroup) {
        const c = this.chat(chat.id, chat.title);
        this.recordMember(c, msg.from);
        if (!(await this.handleLinkGuard(msg, c))
            && !(await this.handleMentionGuard(msg, c))
            && !(await this.handleKeywordGuard(msg, c))
            && !(await this.handleForwardGuard(msg, c))) {
          await this.handleFloodGuard(msg, c);
        }
      }
    }
  }
}

module.exports = { GuardBot, DEFAULT_CONFIG };
