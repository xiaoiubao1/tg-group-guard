'use strict';
// 虚拟测试：mock Telegram API，不联网。node test/virtual.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { GuardBot } = require('../src/bot');

const calls = [];
let msgSeq = 1000;
const admins = new Set(['-1001:111']); // chatId:userId
async function api(method, params = {}) {
  calls.push({ method, params });
  if (method === 'sendMessage') return { message_id: ++msgSeq, chat: { id: params.chat_id } };
  if (method === 'getChatMember') {
    return { status: admins.has(`${params.chat_id}:${params.user_id}`) ? 'administrator' : 'member' };
  }
  return true;
}
const count = m => calls.filter(c => c.method === m).length;
const last = m => [...calls].reverse().find(c => c.method === m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-'));
  let seed = 0.42;
  const rng = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  const bot = new GuardBot({ api, dataDir, ownerId: 111, log: () => {}, rng });
  bot.load();
  const chat = { id: -1001, type: 'supergroup', title: '测试群' };
  let passed = 0;
  const ok = (name, cond) => { assert(cond, name); passed++; console.log(`ok ${passed} - ${name}`); };

  // 1. 入群 -> 禁言 + 发验证题
  const newbie = { id: 222, first_name: '新人', is_bot: false };
  await bot.handleUpdate({ chat_member: {
    chat, old_chat_member: { status: 'left', user: newbie },
    new_chat_member: { status: 'member', user: newbie },
  } });
  ok('入群被禁言', last('restrictChatMember').params.permissions.can_send_messages === false);
  ok('发出验证题', !!last('sendMessage').params.reply_markup);
  const key = '-1001:222';
  const answer = bot.state.pending[key].answer;

  // 2. 别人点验证按钮无效
  await bot.handleUpdate({ callback_query: { id: 'c1', from: { id: 999 }, data: `v:-1001:222:${answer}`,
    message: { chat, message_id: 1 } } });
  ok('别人点按钮被拦', /不是你的验证/.test(last('answerCallbackQuery').params.text));
  ok('验证仍在进行', !!bot.state.pending[key]);

  // 3. 答对 -> 解禁 + 删验证题 + 欢迎语
  await bot.handleUpdate({ callback_query: { id: 'c2', from: newbie, data: `v:-1001:222:${answer}`,
    message: { chat, message_id: 1 } } });
  ok('答对后解禁', last('restrictChatMember').params.permissions.can_send_messages === true);
  ok('验证题消息被删', count('deleteMessage') >= 1);
  ok('发出欢迎语', /欢迎/.test(last('sendMessage').params.text));
  ok('pending 已清除', !bot.state.pending[key]);

  // 4. 答错 3 次 -> 踢出（ban+unban）
  const bad = { id: 333, first_name: '广告哥', is_bot: false };
  await bot.handleUpdate({ chat_member: { chat,
    old_chat_member: { status: 'left', user: bad }, new_chat_member: { status: 'member', user: bad } } });
  const badAns = bot.state.pending['-1001:333'].answer;
  for (let i = 0; i < 3; i++) {
    await bot.handleUpdate({ callback_query: { id: `cb${i}`, from: bad,
      data: `v:-1001:333:${badAns + 100}`, message: { chat, message_id: 2 } } });
  }
  ok('答错3次被踢', count('banChatMember') === 1 && count('unbanChatMember') === 1);

  // 5. 超时 -> 踢出
  bot.chat(-1001).config.timeoutSec = 0.05;
  const slow = { id: 444, first_name: '慢吞吞', is_bot: false };
  await bot.handleUpdate({ chat_member: { chat,
    old_chat_member: { status: 'left', user: slow }, new_chat_member: { status: 'member', user: slow } } });
  await sleep(150);
  ok('超时被踢', count('banChatMember') === 2);
  bot.chat(-1001).config.timeoutSec = 120;

  // 6. 入群申请 -> 私聊验证 -> 答对批准
  const applicant = { id: 555, first_name: '申请人', is_bot: false };
  await bot.handleUpdate({ chat_join_request: { chat, from: applicant, user_chat_id: 555 } });
  ok('申请者收到私聊验证题', last('sendMessage').params.chat_id === 555);
  const reqAns = bot.state.pending['-1001:555'].answer;
  await bot.handleUpdate({ callback_query: { id: 'c3', from: applicant,
    data: `v:-1001:555:${reqAns}`, message: { chat: { id: 555, type: 'private' }, message_id: 3 } } });
  ok('答对后批准入群申请', count('approveChatJoinRequest') === 1);

  // 7. 入群申请答错 3 次 -> 拒绝
  const applicant2 = { id: 666, first_name: '申请人2', is_bot: false };
  await bot.handleUpdate({ chat_join_request: { chat, from: applicant2, user_chat_id: 666 } });
  const reqAns2 = bot.state.pending['-1001:666'].answer;
  for (let i = 0; i < 3; i++) {
    await bot.handleUpdate({ callback_query: { id: `cr${i}`, from: applicant2,
      data: `v:-1001:666:${reqAns2 + 100}`, message: { chat: { id: 666, type: 'private' }, message_id: 4 } } });
  }
  ok('申请答错3次被拒绝', count('declineChatJoinRequest') === 1);

  // 8. 管理面板：按钮原地编辑，不发新消息
  const beforeSend = count('sendMessage');
  await bot.handleUpdate({ message: { message_id: 10, chat, from: { id: 111, first_name: '群主' }, text: '/guard' } });
  ok('管理员能开面板', count('sendMessage') === beforeSend + 1);
  const sendAfterPanel = count('sendMessage');
  await bot.handleUpdate({ callback_query: { id: 'p1', from: { id: 111 }, data: 'p:link',
    message: { chat, message_id: 11 } } });
  ok('面板按钮原地编辑', count('editMessageText') === 1 && count('sendMessage') === sendAfterPanel);
  ok('链接拦截已切换为全体', bot.chat(-1001).config.linkGuard === 'all');
  await bot.handleUpdate({ callback_query: { id: 'p2', from: { id: 111 }, data: 'p:link',
    message: { chat, message_id: 11 } } });
  await bot.handleUpdate({ callback_query: { id: 'p3', from: { id: 111 }, data: 'p:link',
    message: { chat, message_id: 11 } } });
  ok('链接拦截切回新人24h', bot.chat(-1001).config.linkGuard === 'new');

  // 9. 非管理员开面板/改设置被拦
  await bot.handleUpdate({ callback_query: { id: 'p4', from: { id: 222 }, data: 'p:verify',
    message: { chat, message_id: 11 } } });
  ok('非管理员改设置被拦', /只有群管理员/.test(last('answerCallbackQuery').params.text)
    && bot.chat(-1001).config.verify === true);

  // 10. 链接拦截：新人发链接删，老成员放行
  const delBefore = count('deleteMessage');
  await bot.handleUpdate({ message: { message_id: 20, chat, from: newbie,
    text: '加我 https://example.com 赚钱' } });
  ok('新人链接被删', count('deleteMessage') === delBefore + 1);
  await bot.handleUpdate({ message: { message_id: 21, chat, from: { id: 777, first_name: '老成员' },
    text: '分享 https://example.com' } });
  ok('老成员链接放行', count('deleteMessage') === delBefore + 1);

  // 11. 入群系统消息清理 + 不重复验证
  const delBefore2 = count('deleteMessage');
  await bot.handleUpdate({ message: { message_id: 22, chat, from: newbie, new_chat_members: [newbie] } });
  ok('系统入群消息被清理', count('deleteMessage') === delBefore2 + 1);

  // 12. 持久化落盘
  bot.saveNow();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8'));
  ok('状态已落盘', saved.chats['-1001'].stats.passed === 2 && saved.chats['-1001'].stats.failed === 3);

  console.log(`\n全部 ${passed} 项虚拟测试通过`);
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}
main().catch(e => { console.error('测试失败:', e.message); process.exit(1); });
