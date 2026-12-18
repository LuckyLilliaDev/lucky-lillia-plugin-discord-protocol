import { Schema } from '@luckylillia-dev/plugin-sdk'
import { GatewayIntent } from './types.js'

export interface Config {
  token: string
  messageContent: boolean
  guildMembers: boolean
  slash: boolean
  endpoint: string
  gatewayUrl: string
  mediaMaxSize: number
  mediaCacheDays: number
}

export const DEFAULT_ENDPOINT = 'https://discord.com/api/v10'

/** Standard Discord bot token: three dot-separated base64url segments */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{16,}$/

/** Accepts raw token or one accidentally pasted with a leading `Bot ` prefix. */
export function normalizeToken(raw: string): string {
  const trimmed = raw.trim()
  return /^Bot\s+/i.test(trimmed) ? trimmed.replace(/^Bot\s+/i, '').trim() : trimmed
}

/** Discord bot tokens encode the bot user snowflake as base64 in the first segment. */
export function userIdFromToken(token: string): string | undefined {
  const first = normalizeToken(token).split('.')[0]
  if (!first) return undefined
  try {
    const decoded = Buffer.from(first, 'base64').toString('utf8')
    return /^\d{15,22}$/.test(decoded) ? decoded : undefined
  } catch {
    return undefined
  }
}

export function resolveIntents(config: Pick<Config, 'messageContent' | 'guildMembers'>): number {
  let intents = GatewayIntent.GUILDS
    | GatewayIntent.GUILD_MESSAGES
    | GatewayIntent.GUILD_MESSAGE_REACTIONS
    | GatewayIntent.DIRECT_MESSAGES
    | GatewayIntent.DIRECT_MESSAGE_REACTIONS
  if (config.messageContent) intents |= GatewayIntent.MESSAGE_CONTENT
  if (config.guildMembers) intents |= GatewayIntent.GUILD_MEMBERS
  return intents
}

// Root Schema.object so WebUI SchemaForm renders native controls instead of falling back to raw JSON.
export const Config: Schema<Config> = Schema.object({
  token: Schema.string().role('secret').default('')
    .description('Bot Token：在 Discord Developer Portal → 应用 → Bot 页面点击 Reset Token 获得'),
  messageContent: Schema.boolean().default(true)
    .description('接收消息正文（MESSAGE CONTENT INTENT）：需先在 Discord Developer Portal → Bot → Privileged Gateway Intents 中开启；关闭后服务器频道仅能读取 @ 机器人与私信内容'),
  guildMembers: Schema.boolean().default(false)
    .description('接收成员变动事件（SERVER MEMBERS INTENT）：启用后接收成员加入、离开和资料更新事件，需先在 Developer Portal 中开启对应开关'),
  slash: Schema.boolean().default(true)
    .description('同步全局斜杠指令：把符合 Discord 命名规范的插件指令自动同步到「/」斜杠命令菜单'),
  endpoint: Schema.string().role('link').default(DEFAULT_ENDPOINT)
    .description('Discord API 地址：默认官方 v10 接口，使用反向代理或镜像时修改'),
  gatewayUrl: Schema.string().role('link').default('')
    .description('自定义 Gateway 地址：留空自动通过 /gateway/bot 获取，使用网关反代时填写 ws:// 或 wss:// 地址'),
  mediaMaxSize: Schema.natural().min(0).max(100).default(25)
    .description('媒体下载上限（MB）：收到的图片、语音、视频和文件不超过此大小时下载到本地缓存供插件使用（0 为保留原始 CDN 链接不下载）'),
  mediaCacheDays: Schema.natural().min(1).default(7)
    .description('媒体缓存保留天数：下载到本地的媒体文件保留天数'),
}) as Schema<Config>
