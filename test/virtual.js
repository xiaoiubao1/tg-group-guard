'use strict';
// 虚拟测试：mock Telegram API + mock Turnstile siteverify，不联网。node test/virtual.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { GuardBot } = require('../src/bot');
const { createGuardHttpServer } = require('../src/http-server');

const calls = [];
let msgSeq = 1000;
const admins = new Set(['-1001:111']);
async function api(method, params = {}) {
  calls.push({ method, params });
  if (method === 'sendMessage') return { message_id: ++msgSeq, chat: { id: params.chat_id } };
  if (method === 'getChatMember') {
    if (params.user_id === 3001) return { status: 'left' };
    return { status: admins.has(`${params.chat_id}:${params.user_id}`) ? 'administrator' : 'member' };
  }
  if (method === 'getChatAdministrators') {
    return [{ user: { id: 111, first_name: '群主', username: 'groupowner' }, status: 'creator' }];
  }
  return true;
}
// mock Turnstile：token 以 good- 开头才通过
async function fetchImpl(url, opts) {
  if (String(url).includes('ip-api.com')) {
    return { json: async () => ({ status: 'success', country: '中国', regionName: '湖南', city: '长沙', isp: '电信' }) };
  }
  assert(String(url).includes('challenges.cloudflare.com/turnstile/v0/siteverify'));
  const body = new URLSearchParams(opts.body.toString());
  return { json: async () => ({ success: String(body.get('response')).startsWith('good-') }) };
}
const count = m => calls.filter(c => c.method === m).length;
const last = m => [...calls].reverse().find(c => c.method === m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-'));
  const bot = new GuardBot({
    api, dataDir, ownerId: 111, log: () => {}, fetchImpl,
    publicBaseUrl: 'https://bot.example.com',
    turnstileSitekey: 'sitekey-test', turnstileSecret: 'secret-test',
  });
  bot.me = { id: 999000, username: 'guard_test_bot' };
  bot.load();
  const chat = { id: -1001, type: 'supergroup', title: '测试群' };
  let passed = 0;
  const ok = (name, cond) => { assert(cond, name); passed++; console.log(`ok ${passed} - ${name}`); };
  const join = user => bot.handleUpdate({ chat_member: { chat,
    old_chat_member: { status: 'left', user }, new_chat_member: { status: 'member', user } } });

  // 1. 入群 -> 禁言 + 群里弹提示私聊 bot（深链按钮）
  const newbie = { id: 222, first_name: '新人', is_bot: false };
  await join(newbie);
  ok('入群被禁言', last('restrictChatMember').params.permissions.can_send_messages === false);
  const prompt = last('sendMessage');
  ok('群里提示私聊验证', /私聊机器人/.test(prompt.params.text) && /10 分钟/.test(prompt.params.text) && /永久禁言/.test(prompt.params.text));
  const deepLink = prompt.params.reply_markup.inline_keyboard[0][0].url;
  ok('深链指向 bot 私聊', deepLink.startsWith('https://t.me/guard_test_bot?start=v_'));
  const startToken = deepLink.split('start=v_')[1];
  const key = '-1001:222';
  ok('pending 已登记', !!bot.state.pending[key]);

  // 2. 别人点深链私聊 -> 拒绝
  await bot.handleUpdate({ message: { message_id: 1, chat: { id: 999, type: 'private' },
    from: { id: 999, first_name: '路人' }, text: `/start v_${startToken}` } });
  ok('别人私聊被拒', /不是你的验证/.test(last('sendMessage').params.text));

  // 3. 本人私聊 -> 弹出网站验证按钮
  await bot.handleUpdate({ message: { message_id: 2, chat: { id: 222, type: 'private' },
    from: newbie, text: `/start v_${startToken}` } });
  const dm = last('sendMessage');
  ok('私聊弹出网站验证按钮',
    dm.params.reply_markup.inline_keyboard[0][0].url.startsWith('https://bot.example.com/guard/verify?t='));
  const webToken = bot.state.pending[key].webToken;

  // 4. Turnstile 不通过 -> 仍禁言；通过 -> 解禁+删提示+欢迎语+私聊通知
  let r = await bot.submitWebVerify(webToken, { turnstileToken: 'bad-1' });
  ok('CF验证不通过被拒', !r.ok && !!bot.state.pending[key]);
  r = await bot.submitWebVerify(webToken, { turnstileToken: 'good-1', ip: '1.2.3.4', country: 'CN', ua: 'TestUA/1.0', client: { lang: 'zh-CN', tz: 'Asia/Shanghai', platform: 'iPhone', screen: '390x844' } });
  ok('CF验证通过', r.ok);
  ok('通过后解禁', last('restrictChatMember').params.permissions.can_send_messages === true);
  ok('群里提示消息被删', count('deleteMessage') >= 1);
  ok('私聊收到通过通知', calls.some(c => c.method === 'sendMessage'
    && c.params.chat_id === 222 && /验证通过/.test(c.params.text)));
  ok('发出欢迎语', calls.some(c => c.method === 'sendMessage' && /欢迎/.test(c.params.text || '')));
  ok('pending 已清除', !bot.state.pending[key]);
  r = await bot.submitWebVerify(webToken, { turnstileToken: 'good-2' });
  ok('同一链接不能重复用', !r.ok && r.status === 404);

  // 5. 超时未验证 -> 永久禁言（不踢），私聊重新生成链接可解禁
  bot.chat(-1001).config.timeoutSec = 0.05;
  await join({ id: 444, first_name: '慢吞吞', is_bot: false });
  await sleep(150);
  ok('超时永久禁言不踢人', count('banChatMember') === 0
    && bot.state.pending['-1001:444']?.expired === true
    && /永久禁言/.test(last('editMessageText').params.text));
  bot.chat(-1001).config.timeoutSec = 600;
  const oldWeb = bot.state.pending['-1001:444'].webToken;
  await bot.handleUpdate({ message: { message_id: 60, chat: { id: 444, type: 'private' },
    from: { id: 444, first_name: '慢吞吞' }, text: '/start' } });
  ok('私聊/start重新生成验证链接', bot.state.pending['-1001:444'].webToken !== oldWeb
    && bot.state.pending['-1001:444'].expired === false
    && /打开网页验证/.test(last('sendMessage').params.reply_markup.inline_keyboard[0][0].text));
  const rr = await bot.submitWebVerify(bot.state.pending['-1001:444'].webToken, { turnstileToken: 'good-444' });
  ok('重新验证通过解禁', rr.ok && !bot.state.pending['-1001:444']
    && last('restrictChatMember').params.permissions.can_send_messages === true);
  bot.chat(-1001).config.timeoutSec = 600;

  // 6. 入群申请 -> 私聊网站验证 -> 通过批准 / 不通过可重试
  const applicant = { id: 555, first_name: '申请人', is_bot: false };
  await bot.handleUpdate({ chat_join_request: { chat, from: applicant, user_chat_id: 555 } });
  ok('申请者收到网站验证按钮',
    last('sendMessage').params.reply_markup.inline_keyboard[0][0].url.includes('/guard/verify?t='));
  const reqToken = bot.state.pending['-1001:555'].webToken;
  r = await bot.submitWebVerify(reqToken, { turnstileToken: 'bad-x' });
  ok('申请验证不通过不拒绝申请', !r.ok && count('declineChatJoinRequest') === 0);
  r = await bot.submitWebVerify(reqToken, { turnstileToken: 'good-x' });
  ok('申请验证通过后批准', r.ok && count('approveChatJoinRequest') === 1);

  // 7. 入群申请超时 -> 拒绝
  bot.chat(-1001).config.timeoutSec = 0.05;
  await bot.handleUpdate({ chat_join_request: { chat,
    from: { id: 666, first_name: '申请人2', is_bot: false }, user_chat_id: 666 } });
  await sleep(150);
  ok('申请超时被拒绝', count('declineChatJoinRequest') === 1);
  bot.chat(-1001).config.timeoutSec = 600;

  // 8. 管理面板：按钮原地编辑，不发新消息
  const beforeSend = count('sendMessage');
  await bot.handleUpdate({ message: { message_id: 10, chat, from: { id: 111, first_name: '群主' }, text: '/guard' } });
  ok('管理员能开面板', count('sendMessage') === beforeSend + 1);
  const sendAfterPanel = count('sendMessage');
  await bot.handleUpdate({ callback_query: { id: 'p1', from: { id: 111 }, data: 'p:link',
    message: { chat, message_id: 11 } } });
  ok('面板按钮原地编辑', count('editMessageText') >= 1 && count('sendMessage') === sendAfterPanel);
  ok('链接拦截已切换为关', bot.chat(-1001).config.linkGuard === 'off');
  await bot.handleUpdate({ callback_query: { id: 'p2', from: { id: 111 }, data: 'p:link',
    message: { chat, message_id: 11 } } });
  await bot.handleUpdate({ callback_query: { id: 'p3', from: { id: 111 }, data: 'p:link',
    message: { chat, message_id: 11 } } });
  ok('链接拦截切回全体禁止', bot.chat(-1001).config.linkGuard === 'all');
  await bot.handleUpdate({ callback_query: { id: 'p4', from: { id: 222 }, data: 'p:verify',
    message: { chat, message_id: 11 } } });
  ok('非管理员改设置被拦', /只有群管理员/.test(last('answerCallbackQuery').params.text)
    && bot.chat(-1001).config.verify === true);

  // 9. 链接拦截：新人发链接删，老成员放行
  const delBefore = count('deleteMessage');
  await bot.handleUpdate({ message: { message_id: 20, chat, from: newbie,
    text: '加我 https://example.com 赚钱' } });
  ok('新人链接被删', count('deleteMessage') === delBefore + 1);
  await bot.handleUpdate({ message: { message_id: 21, chat, from: { id: 777, first_name: '老成员' },
    text: '分享 example.com 好东西' } });
  ok('全体禁止链接含域名型', count('deleteMessage') === delBefore + 2);
  await bot.handleUpdate({ message: { message_id: 23, chat, from: { id: 111, first_name: '群主' },
    text: '管理员发 https://example.com' } });
  ok('管理员链接放行', count('deleteMessage') === delBefore + 2);

  // 10. HTTP 验证页：页面含 Turnstile、提交走 siteverify
  await join({ id: 888, first_name: '网页新人', is_bot: false });
  const httpToken = bot.state.pending['-1001:888'].webToken;
  const server = createGuardHttpServer(bot, () => {});
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  const pageRes = await fetch(`http://127.0.0.1:${port}/guard/verify?t=${httpToken}`);
  const pageHtml = await pageRes.text();
  ok('验证页含 Turnstile 组件', pageRes.status === 200
    && pageHtml.includes('cf-turnstile') && pageHtml.includes('sitekey-test')
    && !pageHtml.includes('算术'));
  const submitRes = await fetch(`http://127.0.0.1:${port}/guard/verify/submit`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: httpToken, turnstileToken: 'good-http' }),
  });
  ok('网页提交验证通过', submitRes.status === 200 && (await submitRes.json()).ok === true);
  const health = await fetch(`http://127.0.0.1:${port}/guard/healthz`);
  ok('healthz 正常', health.status === 200);
  server.close();

  // 10b. 禁止艾特群外用户（默认仅新人24h）
  const mentionMsg = (id, from, name) => ({ message: { message_id: id, chat, from,
    text: `快来 @${name} 赚钱`, entities: [{ type: 'mention', offset: 3, length: name.length + 1 }] } });
  const delBeforeM = count('deleteMessage');
  await bot.handleUpdate(mentionMsg(30, newbie, 'outside_ad'));
  ok('新人艾特群外用户被删', count('deleteMessage') === delBeforeM + 1);
  await bot.handleUpdate({ message: { message_id: 31, chat,
    from: { id: 8888, first_name: '老王', username: 'laowang' }, text: '大家好' } });
  await bot.handleUpdate(mentionMsg(32, newbie, 'laowang'));
  ok('艾特群内成员放行', count('deleteMessage') === delBeforeM + 1);
  await bot.handleUpdate(mentionMsg(33, newbie, 'groupowner'));
  ok('艾特管理员放行', count('deleteMessage') === delBeforeM + 1);
  await bot.handleUpdate({ message: { message_id: 34, chat, from: newbie, text: '看这个人',
    entities: [{ type: 'text_mention', offset: 0, length: 4, user: { id: 3001, first_name: '群外人' } }] } });
  ok('艾特已退群用户被删', count('deleteMessage') === delBeforeM + 2);
  await bot.handleUpdate(mentionMsg(35, { id: 777, first_name: '老成员' }, 'outside_ad'));
  ok('老成员艾特群外默认放行（面板可切全体）', count('deleteMessage') === delBeforeM + 2);

  // 11. .R 举报广告：4 票同意禁言
  const adUser = { id: 1001, first_name: '广告号', is_bot: false };
  const adMsg = { message_id: 500, chat, from: adUser, text: '加微信赚钱' };
  await bot.handleUpdate({ message: { message_id: 501, chat,
    from: { id: 2001, first_name: '群友甲' }, text: '.R', reply_to_message: adMsg } });
  const voteMsg = last('sendMessage');
  ok('举报弹出投票消息', /广告举报/.test(voteMsg.params.text)
    && voteMsg.params.reply_markup.inline_keyboard[0][0].text.includes('1/4'));
  const reportId = Object.keys(bot.state.reports)[0];
  await bot.handleUpdate({ callback_query: { id: 'r0', from: adUser, data: `r:${reportId}:no`,
    message: { chat, message_id: voteMsg.params.message_id || 502 } } });
  ok('被举报人不能投票', /不能投票/.test(last('answerCallbackQuery').params.text));
  for (const uid of [2002, 2003]) {
    await bot.handleUpdate({ callback_query: { id: `r${uid}`, from: { id: uid, first_name: '群友' },
      data: `r:${reportId}:yes`, message: { chat, message_id: 502 } } });
  }
  ok('3票时还没禁言', !!bot.state.reports[reportId]);
  const restrictBefore = count('restrictChatMember');
  await bot.handleUpdate({ callback_query: { id: 'r2004', from: { id: 2004, first_name: '群友丁' },
    data: `r:${reportId}:yes`, message: { chat, message_id: 502 } } });
  ok('4票同意禁言广告号', count('restrictChatMember') === restrictBefore + 1
    && last('restrictChatMember').params.user_id === 1001
    && last('restrictChatMember').params.until_date > Date.now() / 1000 + 23 * 3600);
  ok('广告消息被删', calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 500));
  ok('投票消息更新为成立', /举报成立/.test(last('editMessageText').params.text));

  // 12. 举报反对票达阈值取消；管理员举报直接成立
  const adMsg2 = { message_id: 510, chat, from: { id: 1002, first_name: '疑似广告' }, text: '看看这个' };
  await bot.handleUpdate({ message: { message_id: 511, chat,
    from: { id: 2001, first_name: '群友甲' }, text: '.r', reply_to_message: adMsg2 } });
  const reportId2 = Object.keys(bot.state.reports)[0];
  for (const uid of [2002, 2003, 2004, 2005]) {
    await bot.handleUpdate({ callback_query: { id: `n${uid}`, from: { id: uid, first_name: '群友' },
      data: `r:${reportId2}:no`, message: { chat, message_id: 512 } } });
  }
  ok('反对4票举报取消', !bot.state.reports[reportId2] && /举报已取消/.test(last('editMessageText').params.text));
  const adMsg3 = { message_id: 520, chat, from: { id: 1003, first_name: '广告号2' }, text: '刷单' };
  await bot.handleUpdate({ message: { message_id: 521, chat,
    from: { id: 111, first_name: '群主' }, text: '.R', reply_to_message: adMsg3 } });
  ok('管理员举报直接禁言', last('restrictChatMember').params.user_id === 1003);

  // 13. 管理员日志与用户信息（含入群 IP，只能私聊查）
  await bot.handleUpdate({ message: { message_id: 599, chat, from: { id: 111, first_name: '群主' }, text: '/logs' } });
  ok('群里查日志被拦并删指令', /只能管理员私聊/.test(last('sendMessage').params.text)
    && calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 599));
  const dmAdmin = text => bot.handleUpdate({ message: { message_id: 600,
    chat: { id: 111, type: 'private' }, from: { id: 111, first_name: '群主' }, text } });
  await dmAdmin('/logs 20');
  const logDm = [...calls].reverse().find(c => c.method === 'sendMessage' && c.params.chat_id === 111);
  ok('日志私发管理员且含IP', !!logDm && /日志/.test(logDm.params.text) && logDm.params.text.includes('1.2.3.4'));
  await dmAdmin('/userinfo 222');
  const infoDm = [...calls].reverse().find(c => c.method === 'sendMessage' && c.params.chat_id === 111);
  bot.chat(-1001).users['222'].username = 'newbie_test';
  await dmAdmin('/userinfo @newbie_test');
  const infoDm2 = [...calls].reverse().find(c => c.method === 'sendMessage' && c.params.chat_id === 111);
  ok('按用户名也能查', infoDm2.params.text.includes('1.2.3.4'));
  ok('私聊查询群里不发消息', !calls.some(c => c.method === 'sendMessage'
    && c.params.chat_id === -1001 && /已私发/.test(c.params.text || '')));
  ok('用户信息含IP归属地与设备', infoDm.params.text.includes('1.2.3.4')
    && infoDm.params.text.includes('长沙') && infoDm.params.text.includes('电信')
    && infoDm.params.text.includes('Asia/Shanghai'));

  // 13b. 退群逃避：验证中退群累计3次拉黑；禁言中退群重进恢复禁言；多次进出每次都要验证
  const evader = { id: 4001, first_name: '逃避者', is_bot: false };
  const leave = user => bot.handleUpdate({ chat_member: { chat,
    old_chat_member: { status: 'restricted', user }, new_chat_member: { status: 'left', user } } });
  for (let i = 0; i < 3; i++) { await join(evader); await leave(evader); }
  ok('验证中退群3次拉黑', bot.chat(-1001).users['4001'].evadeCount === 3
    && calls.some(c => c.method === 'banChatMember' && c.params.user_id === 4001));
  const mutedUser = { id: 4002, first_name: '禁言者', is_bot: false };
  bot.chat(-1001).users['4002'] = { id: 4002, mutedUntil: Date.now() + 30 * 60000 };
  await join(mutedUser);
  ok('禁言未到期重进恢复禁言', last('restrictChatMember').params.user_id === 4002
    && /禁言继续/.test(last('sendMessage').params.text)
    && !bot.state.pending['-1001:4002']);
  await leave(applicant);
  await join(applicant);
  ok('通过过的人重进仍要重新验证', !!bot.state.pending['-1001:555']
    && bot.chat(-1001).users['555'].passCount >= 1);
  await bot.submitWebVerify(bot.state.pending['-1001:555'].webToken, { turnstileToken: 'good-again' });

  // 13c. 私聊权限与拉群限制
  const dm2 = (from, text) => bot.handleUpdate({ message: {
    message_id: 900, chat: { id: from.id, type: 'private' }, from, text } });
  await dm2({ id: 6001, first_name: '路人' }, '/start');
  ok('普通人私聊只看到说明', /完成网站验证/.test(last('sendMessage').params.text)
    && !/设置面板/.test(last('sendMessage').params.text));
  await dm2({ id: 6001, first_name: '路人' }, '/logs');
  ok('普通人私聊查不了日志', /只有管理员/.test(last('sendMessage').params.text));
  await dm2({ id: 111, first_name: '主人' }, '/logs');
  ok('管理员私聊能查全部日志', /全部群最近/.test(last('sendMessage').params.text));
  const addedBy = from => bot.handleUpdate({ my_chat_member: {
    chat: { id: -2002, type: 'supergroup', title: '新群' }, from,
    old_chat_member: { status: 'left', user: { id: 1, is_bot: true } },
    new_chat_member: { status: 'member', user: { id: 1, is_bot: true } } } });
  await addedBy({ id: 6001, first_name: '路人' });
  ok('非管理员拉bot进群自动退出', count('leaveChat') === 1);
  await addedBy({ id: 111, first_name: '主人' });
  ok('管理员拉bot进群正常就位', count('leaveChat') === 1 && /已就位/.test(last('sendMessage').params.text));

  // 13e. 举报禁言时长可选（含永久）
  const panelCb = action => bot.handleUpdate({ callback_query: {
    id: 'cbx', from: { id: 111, first_name: '群主' }, data: `p:${action}`,
    message: { message_id: 960, chat } } });
  await panelCb('reportmute'); await panelCb('reportmute'); await panelCb('reportmute');
  ok('面板可切到永久禁言', bot.chat(-1001).config.reportMuteHours === 0
    && /永久/.test(last('editMessageText').params.text));
  await bot.handleUpdate({ message: { message_id: 971, chat,
    from: { id: 8001, first_name: '举报者2' }, text: '.r',
    reply_to_message: { message_id: 970, chat, from: { id: 8002, first_name: '广告号2' }, text: '广告' } } });
  const rid3 = Object.keys(bot.state.reports)[0];
  await bot.handleUpdate({ callback_query: { id: 'r8003', from: { id: 111, first_name: '群主' },
    data: `r:${rid3}:yes`, message: { chat, message_id: 972 } } });
  ok('举报成立永久禁言（无到期）', last('restrictChatMember').params.user_id === 8002
    && !('until_date' in last('restrictChatMember').params)
    && /永久禁言/.test(last('editMessageText').params.text));
  await panelCb('reportmute');
  ok('面板可切回24小时', bot.chat(-1001).config.reportMuteHours === 24);

  // 13f. 退群记录与状态
  const leaver = { id: 9001, first_name: '退群者', is_bot: false };
  bot.chat(-1001).users['9001'] = { id: 9001, inGroup: true, mutedUntil: Date.now() + 86400000 };
  await bot.handleUpdate({ message: { message_id: 980, chat, from: leaver, left_chat_member: leaver } });
  await bot.handleUpdate({ chat_member: { chat,
    old_chat_member: { status: 'member', user: leaver },
    new_chat_member: { status: 'left', user: leaver } } });
  ok('退群只记一次且状态已退群', bot.chat(-1001).users['9001'].leaveCount === 1
    && bot.chat(-1001).users['9001'].inGroup === false);

  // 13g. 超时提示自动删除
  bot.chat(-1001).config.timeoutSec = 0.05;
  bot.chat(-1001).config.expiredPromptDeleteSec = 0.05;
  await join({ id: 9101, first_name: '超时者', is_bot: false });
  await sleep(250);
  ok('超时提示1小时后自动删（测试缩短）', bot.state.pending['-1001:9101']?.expired === true
    && bot.state.pending['-1001:9101']?.messageId === null);
  bot.chat(-1001).config.timeoutSec = 600;
  bot.chat(-1001).config.expiredPromptDeleteSec = 3600;

  // 13h. 关键词/转发/刷屏/同IP/私聊面板
  const gmsg = (id, from, text, extra = {}) => bot.handleUpdate({ message: {
    message_id: id, chat, from, text, ...extra } });
  let delN = count('deleteMessage');
  await gmsg(1001, { id: 9201, first_name: '广告' }, '兼职刷单日赚500加微信');
  ok('关键词广告被删', count('deleteMessage') === delN + 1);
  await gmsg(1002, { id: 111, first_name: '群主' }, '/addword 测试词');
  await gmsg(1003, { id: 9201, first_name: '广告' }, '这是测试词');
  ok('自定义关键词生效', count('deleteMessage') === delN + 2);
  bot.chat(-1001).joinedAt['9202'] = Date.now();
  await gmsg(1004, { id: 9202, first_name: '新人' }, '转发内容',
    { forward_origin: { type: 'channel', chat: { id: -999, title: '广告频道' } } });
  ok('新人转发被删', count('deleteMessage') === delN + 3);
  for (let i = 0; i < 3; i++) await gmsg(1010 + i, { id: 9203, first_name: '刷屏' }, '重复内容');
  ok('刷屏禁言10分钟', /刷屏已被禁言/.test(last('sendMessage').params.text)
    && bot.chat(-1001).users['9203'].mutedUntil > Date.now());
  await join({ id: 9204, first_name: '同IP号', is_bot: false });
  const ipToken = bot.state.pending['-1001:9204'].webToken;
  await bot.submitWebVerify(ipToken, { turnstileToken: 'good-ip', ip: '1.2.3.4', country: 'CN' });
  ok('同IP多账号只记录不私聊提醒', bot.state.events.some(e => e.type === 'same_ip')
    && !calls.some(c => c.method === 'sendMessage' && /同 IP 多账号/.test(c.params.text || '')));
  await dm2({ id: 111, first_name: '主人' }, '/guard');
  ok('私聊面板选群', /选择要设置的群/.test(last('sendMessage').params.text));
  await bot.handleUpdate({ callback_query: { id: 'pc1', from: { id: 111 }, data: 'pchat:-1001',
    message: { chat: { id: 111, type: 'private' }, message_id: 1020 } } });
  ok('私聊打开群面板', /入群管理设置/.test(last('editMessageText').params.text)
    && last('editMessageText').params.reply_markup.inline_keyboard.flat()
      .some(b => b.callback_data === 'p:keyword:-1001'));
  await bot.handleUpdate({ callback_query: { id: 'pc2', from: { id: 111 }, data: 'p:keyword:-1001',
    message: { chat: { id: 111, type: 'private' }, message_id: 1020 } } });
  ok('私聊面板改设置生效', bot.chat(-1001).config.keywordGuard === false);
  bot.chat(-1001).config.keywordGuard = true;

  // 14. 持久化落盘
  bot.saveNow();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8'));
  ok('状态已落盘', saved.chats['-1001'].stats.passed === 6 && saved.chats['-1001'].stats.failed === 3 && saved.chats['-1001'].stats.reportedMuted === 3 && saved.events.length > 5);

  console.log(`\n全部 ${passed} 项虚拟测试通过`);
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}
main().catch(e => { console.error('测试失败:', e.message); process.exit(1); });
