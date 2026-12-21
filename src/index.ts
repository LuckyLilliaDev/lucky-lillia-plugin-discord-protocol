import type { Context } from '@luckylillia-dev/plugin-sdk'
import { DiscordApi, DiscordError } from './api.js'
import { DiscordBot } from './bot.js'
import { Config, DEFAULT_ENDPOINT, normalizeToken, resolveIntents, TOKEN_PATTERN } from './config.js'
import { DiscordGateway, Status, UpdateQueue } from './gateway.js'
import type { DiscordInternal } from './internal.js'
import { MediaStore } from './media.js'
import { registerTestRoute } from './testRoute.js'

export { Config }
export { DiscordBot, DiscordError, DiscordGateway, Status, UpdateQueue, type DiscordInternal }
export type * as Discord from './types.js'

export const name = 'discord'
export const inject = ['bots', 'std:http', 'webuiServer']

declare module '@luckylillia-dev/plugin-sdk' {
  interface PlatformInternals {
    discord: DiscordInternal
  }
}

const HTTP_TIMEOUT = 120_000
const LOGIN_TIMEOUT = 20_000
const CLEANUP_INTERVAL = 12 * 60 * 60 * 1000

/** One Discord bot per plugin entry; add another entry for another bot. */
export async function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('discord')
  registerTestRoute(ctx, () => config)

  const token = normalizeToken(config.token)
  // Wait cleanly for settings instead of failing the plugin entry before configuration
  if (!token) {
    logger.info('还没有填写 Bot Token，在设置中填好保存后连接')
    return
  }
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error('Bot Token 格式不对，请从 Discord Developer Portal → Bot 页面重新复制')
  }

  // Automatically uses the builtin「代理」plugin when enabled
  const http = ctx.std.http.extend({ timeout: HTTP_TIMEOUT })
  const api = new DiscordApi(http, { token, endpoint: config.endpoint.trim() || DEFAULT_ENDPOINT })
  const bot = new DiscordBot(ctx, api, http, token, { slash: config.slash })

  // Invalid credentials fail immediately so the plugin card shows why; transient network errors retry below
  try {
    const me = await bot.login(AbortSignal.timeout(LOGIN_TIMEOUT))
    logger.info('Discord 机器人 @%s (%s) 已验证身份', me.username, bot.selfId)
  } catch (e) {
    if (e instanceof DiscordError && e.status === 401) {
      throw new Error('Bot Token 无效，请到 Discord Developer Portal 核对')
    }
    logger.warn('连接 Discord 失败: %s，将在后台重试（国内网络请检查「代理」插件是否已启用）', (e as Error).message)
  }

  const media = config.mediaMaxSize > 0
    ? new MediaStore(api, () => ctx.storage.dir('bot', bot.sid), config.mediaMaxSize, message => logger.warn(message))
    : undefined
  bot.setMedia(media)

  let unregisterBot = ctx.bots.register(bot)
  let disposed = false
  const queue = new UpdateQueue(payload => bot.handleDispatch(payload), logger)
  const gateway = new DiscordGateway(ctx, api, token, resolveIntents(config), {
    ready(data) {
      if (disposed) return
      // Unregister under old sid BEFORE mutating bot.selfId/sid so BotsService does not leak a stale entry
      if (data.user?.id && data.user.id !== bot.selfId) {
        unregisterBot()
        bot.handleReady(data)
        unregisterBot = ctx.bots.register(bot)
      } else {
        bot.handleReady(data)
      }
      logger.info('Discord 机器人 @%s (%s) 网关已就绪', data.user?.username ?? '', bot.selfId)
    },
    dispatch(payload) {
      queue.push(payload)
    },
    status(status) {
      bot.setStatus(status)
    },
  }, {
    gatewayUrl: config.gatewayUrl.trim() || undefined,
  })

  ctx.effect(() => {
    media?.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理媒体缓存失败: %s', (e as Error).message))
    gateway.start()
    const cleanup = media && setInterval(() => {
      media.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理媒体缓存失败: %s', (e as Error).message))
    }, CLEANUP_INTERVAL)
    return () => {
      disposed = true
      gateway.stop()
      if (cleanup) clearInterval(cleanup)
      bot.dispose()
    }
  })
}
