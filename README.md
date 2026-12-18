# Discord 协议

用 Bot Token 把 Discord 机器人接入 LuckyLillia。它作为中立层的 Bot 注册（平台 `discord`），无需公网 IP 或 Webhook，通过官方 Gateway v10 WebSocket 与 REST API v10 双向通信：

- 插件指令、`bot/message` 中间件无需改动即可在 Discord 服务器频道、子区（Thread）与私信（DM）中使用；
- Satori 适配器会将其作为 `discord` login 提供给外部 Satori 客户端；
- 零第三方运行时依赖（Node.js `>=22.15` 原生运行），自动跟随内置「代理」插件（HTTP / HTTPS / SOCKS5 同时覆盖 REST 与 Gateway WebSocket）。

## 开始使用

1. 打开 [Discord Developer Portal](https://discord.com/developers/applications) 创建应用，进入 **Bot** 页签生成并复制 **Bot Token**。
2. 在 **Bot → Privileged Gateway Intents** 中开启 **MESSAGE CONTENT INTENT**（必须开启，否则服务器频道消息内容为空，或触发 4014 断开）；如需接收成员进退事件，同时开启 **SERVER MEMBERS INTENT** 并在插件设置中打开对应开关。
3. 在 **OAuth2 → URL Generator** 勾选 `bot`（及可选 `applications.commands`）和所需权限，生成邀请链接将机器人拉入服务器。
4. 在 LuckyLillia WebUI 启用本插件，填入 Bot Token 并点击「测试连接」验证，保存后自动上线。
5. **国内网络**需要先在 WebUI 启用并配置内置「代理」插件（支持 `http://`、`https://`、`socks5://`），REST、Gateway WebSocket 与媒体下载均自动走该代理。

一个插件条目对应一个机器人；需要同时运行多个 Discord 机器人时可添加多个插件条目。

## ID 约定

Bot 方法和 Session 使用同一套 ID，原样传回即可：

| 对象 | ID |
|---|---|
| 私信会话（DM） | `private:<DM 频道 ID>`（`channel.type = 1`） |
| 服务器（Guild） | `<guild_id>`（Snowflake） |
| 文字 / 公告 / 语音 / 分类 / 子区频道 | `<channel_id>`（Snowflake），所在服务器为 `<guild_id>` |
| 消息 | `<message_id>`（Snowflake） |
| 自定义表情反应 | `<name>:<id>`；Unicode 表情直接使用字符本身（如 `👍`） |

## 消息与事件

- **发送**：支持纯文本、Markdown（`<markdown>`、`**粗体**`、`*斜体*`、`__下划线__`、`~~删除线~~`、`||剧透||`、行内代码、代码块、链接）、`@提及`（用户、身份组、`@everyone`、`@here`）、`#频道`、引用回复（`<quote>`）、富文本卡片（`<card>` 转为 Embed）、合并转发（`<message forward>` 转为 Embed 组）、附件（图片/视频/音频/文件，通过 `multipart/form-data` `payload_json` + `files[n]` 上传）以及交互按钮（`<button>` / `<button-group>` 转为 ActionRow + Button）。超长文本按 2000 字符安全拆分并保持代码块闭合。
- **接收**：解析引用回复（置于元素最前）、Markdown 格式、@提及（机器人自身精确解码为 `id: selfId`）、频道引用、附件（支持按上限下载到本地 `file://` 缓存或保留链接）、贴纸。
- **事件**：`message-created`、`message-updated`、`message-deleted`、`reaction-added`、`reaction-removed`、`guild-added`、`guild-removed`、`guild-updated`、`guild-member-added`、`guild-member-removed`、`guild-member-updated`、`channel-added`、`channel-updated`、`channel-deleted`、`interaction/button`，以及原始 `internal`（`_type: "discord/<EVENT_NAME>"`）。
- **按钮与斜杠指令**：按钮点击（`INTERACTION_CREATE` type 3）立即回应 `DEFERRED_UPDATE_MESSAGE`（type 6），回调按钮派发 `interaction/button`，指令按钮派发对应 `message-created`。开启斜杠指令同步后，合法命名的插件指令会自动同步到全局 `/` 菜单。

## 管理方法

`sendMessage`、`sendPrivateMessage`、`getMessage`、`editMessage`、`deleteMessage`、`getMessageList`、`getUser`、`getGuild`、`getGuildList`、`getChannel`、`getChannelList`、`createChannel`、`updateChannel`、`deleteChannel`、`createDirectChannel`、`getGuildMember`、`getGuildMemberList`、`muteGuildMember`（Timeout）、`kickGuildMember`（支持永久封禁）、`getGuildRoleList`、`setGuildMemberRole`、`unsetGuildMemberRole`、`createReaction`、`deleteReaction`、`clearReaction`、`getReactionList`、`updateCommands`。

### bot.internal

其它 Discord REST API v10 端点可通过 `bot.internal` 调用：

```ts
import { internalOf } from '@luckylillia-dev/plugin-sdk'
import type {} from '@luckylillia-dev/plugin-discord-protocol'

const discord = internalOf(session.bot, 'discord')
await discord?.pinMessage(session.channelId!, session.messageId!)
// 或任意端点
await discord?.post(`/channels/${session.channelId}/typing`)
```

## 开发

```sh
npm install
npm run check
npm test
npm run build
```

## 许可

GPL-2.0
