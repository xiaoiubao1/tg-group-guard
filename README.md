# tg-group-guard

Telegram 群聊入群管理机器人。零依赖（Node.js ≥ 18 自带 fetch），长轮询运行，适合跑在小内存服务器/沙盒上，一个实例可同时管多个群，每群配置独立。

## 功能

- **入群验证**（只支持 CF Turnstile 网站验证）：新人入群先禁言，群里弹出提示消息，点按钮私聊机器人，私聊里弹出「🌐 打开网页验证」，完成 Turnstile 后自动解除禁言；一直未私聊/未通过则一直禁言，超时（默认 10 分钟）移出群聊并拉入黑名单（封禁，管理员 `/unban` 可解）
- **入群申请验证**：群开启「需要批准才能加入」时，申请者先收到私聊网站验证，通过自动批准，超时自动拒绝；私聊发不出去则留给管理员手动处理
- **欢迎语**：验证通过后发送，支持 `{name}`（新人）和 `{group}`（群名）占位符，默认 60 秒后自动删除
- **禁止链接**：默认全体非管理员禁止发链接（含 https、www、t.me、裸域名如 example.com），自动删除并警告，满 3 次禁言 1 小时；面板可切为仅新人 24 小时或关闭
- **禁止艾特群外用户**：艾特不在本群的账号（含 t.me/账号、已退群用户）自动删除并警告，满 3 次禁言 1 小时；默认仅管新人 24 小时（避免误伤艾特长期潜水的老成员），面板可切为全体或关闭；艾特群内成员和管理员不受影响
- **举报广告投票**：回复广告消息发 `.R`（也支持 `.r`、`/report`、`举报`），弹出投票消息，同意达到阈值（默认 4 票，面板可切 3/4/5/8）自动禁言 24 小时并删除广告消息；反对达到阈值则取消；管理员举报或投同意票直接成立；10 分钟有效，每人一票可改票
- **管理员日志**：记录入群、验证通过/失败、举报、删链接、管理员处置等事件；管理员发 `/logs` 私发查看，回复某人消息发 `/userinfo` 可查其入群时间、验证时间、入群 IP 及归属地/运营商、时区语言、设备与 UA（只私发管理员，不在群里公开）
- **清理系统消息**：自动删除入群/退群提示
- **设置面板**：管理员在群里发 `/guard`，按钮原地切换各项开关、超时时长，带本群统计
- **处置命令**（管理员，回复对方消息使用）：`/verify` 重新验证、`/kick` 移出、`/ban` 封禁、`/unban` 解封、`/mute [分钟]` 禁言、`/unmute` 解禁；`/setwelcome <文本>` 改欢迎语；`/id` 看 ID
- **防退群逃避**：验证中或禁言中退群算逃避，累计 3 次拉入黑名单；禁言未到期退群重进，禁言继续不给刷掉；多次进出每次入群都要重新验证，以前通过过不放行
- **重启恢复**：未完成的验证会落盘，进程重启后继续计时，过期自动处置

## 部署

1. 在 [@BotFather](https://t.me/BotFather) 用 `/newbot` 建机器人，然后：
   - `/setprivacy` → 选这个机器人 → **Disable**（否则看不到群里的普通消息，链接拦截失效）
   - `/setjoingroups` → **Enable**
2. 在 Cloudflare 建一个 Turnstile 小部件，主机名填验证页域名；把验证页经 Cloudflare Tunnel 指到本机 `HTTP_PORT`（默认 8788），例如已有域名 `bot.example.com` 时加一条 Published application 路由：子域 `bot`、域名 `example.com`、Path `^/guard/.*$`、Service `http://localhost:8788`。
3. 把配置填进 `.env`（参考 `.env.example`）：

   ```ini
   BOT_TOKEN=123456:ABC-DEF...
   OWNER_ID=123456789
   PUBLIC_BASE_URL=https://bot.example.com
   TURNSTILE_SITEKEY=0x4AAAAAAA...
   TURNSTILE_SECRET=0x4AAAAAAA...
   HTTP_PORT=8788
   ```

   `OWNER_ID` 可选，填了你在任何群都能开面板。Turnstile 未配置时入群验证会自动跳过（不会把新人锁死）。

4. 启动：

   ```sh
   ./start.sh        # 后台启动，日志 logs/guard.log
   ./stop.sh         # 停止
   nohup ./watchdog.sh >> logs/watchdog.log 2>&1 &   # 看门狗：挂了自动拉起
   ```

5. 把机器人拉进群，设为**管理员**，打开三个权限：**删除消息、封禁用户、限制成员**。
6. 管理员在群里发 `/guard` 打开设置面板，按需调整。

## 测试

```sh
node test/virtual.js   # 虚拟测试：mock Telegram API，不联网
```

## 数据

状态保存在 `data/data.json`（各群配置、统计、未完成验证），`data/heartbeat.json` 是运行心跳。备份 `data/` 目录即可。`.env` 里有 token，不要提交到仓库。

## License

MIT
