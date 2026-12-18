// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, useEffect, useMemo, useState } from 'react'
import {
  Icon,
  SchemaForm,
  useBots,
  usePluginConfig,
  usePluginContext,
  usePlugins,
  usePluginStatus,
} from '@luckylillia-dev/plugin-sdk/webui'

export const name = '@luckylillia-dev/plugin-discord-protocol'

const LINKS = [
  { label: 'Developer Portal', href: 'https://discord.com/developers/applications' },
  { label: 'Bot 文档', href: 'https://discord.com/developers/docs/intro' },
  { label: '使用说明', href: 'https://github.com/LuckyLilliaDev/lucky-lillia-plugin-discord-protocol#readme' },
]

const ADVANCED_FIELDS = ['endpoint', 'gatewayUrl', 'slash', 'mediaMaxSize', 'mediaCacheDays']

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, minWidth: 0 }
const sectionStack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, minWidth: 0 }
const cardPadding = 'clamp(14px, 4vw, 24px)'
const subCardPadding = 'clamp(14px, 4vw, 20px)'
const accordionHeaderPadding = '12px clamp(12px, 3.5vw, 18px)'
const accordionBodyPadding = '16px clamp(12px, 3.5vw, 20px)'
const mutedStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, overflowWrap: 'anywhere', minWidth: 0 }
const errorStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, color: 'rgb(239 68 68)', overflowWrap: 'anywhere', minWidth: 0 }
const actionBtnStyle = { whiteSpace: 'nowrap', flexShrink: 0, maxWidth: '100%' }
const iconBtnStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  whiteSpace: 'nowrap',
  flexShrink: 0,
  maxWidth: '100%',
}

const BADGE_STYLE = {
  green: { color: 'rgb(22 163 74)', background: 'rgba(34, 197, 94, 0.14)' },
  blue: { color: 'rgb(2 132 199)', background: 'rgba(14, 165, 233, 0.14)' },
  amber: { color: 'rgb(217 119 6)', background: 'rgba(245, 158, 11, 0.14)' },
  red: { color: 'rgb(220 38 38)', background: 'rgba(239, 68, 68, 0.14)' },
}

const STATUS_INFO = {
  1: { label: '在线', ...BADGE_STYLE.green },
  2: { label: '连接中', ...BADGE_STYLE.blue },
  3: { label: '断开中', ...BADGE_STYLE.amber },
  4: { label: '重连中', ...BADGE_STYLE.amber },
  0: { label: '离线', ...BADGE_STYLE.red },
}

function statusOf(status) {
  return STATUS_INFO[status] ?? STATUS_INFO[0]
}

function pill(label, palette) {
  return h('span', {
    style: {
      fontSize: 12,
      fontWeight: 500,
      padding: '3px 10px',
      borderRadius: 9999,
      flexShrink: 0,
      whiteSpace: 'nowrap',
      maxWidth: '100%',
      color: palette.color,
      background: palette.background,
    },
  }, label)
}

function Chevron({ open }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: {
      flexShrink: 0,
      transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
      transition: 'transform 0.18s ease',
    },
  }, h('path', { d: 'm6 9 6 6 6-6' }))
}

function formatBotIdentity(data) {
  const handle = data.username ? `@${data.username}` : data.name || data.id
  const details = []
  if (data.username && data.name && data.name !== data.username) details.push(data.name)
  details.push(`ID ${data.id}`)
  if (typeof data.latency === 'number') details.push(`耗时 ${data.latency} ms`)
  return `${handle}（${details.join('，')}）`
}

function describeProxyPlugin(plugins) {
  if (!plugins) {
    return {
      key: 'loading',
      badge: '检测中',
      palette: BADGE_STYLE.blue,
      text: '正在检测内置「代理」插件状态…',
      action: '',
    }
  }
  const entry = plugins.find(item => item.name === 'builtin:proxy')
  if (!entry || entry.disabled) {
    return {
      key: 'disabled',
      badge: '未启用',
      palette: BADGE_STYLE.amber,
      text: '未启用内置「代理」插件（当前为直连）。国内网络访问 Discord 通常需要先启用并配置「代理」插件（支持 HTTP/HTTPS/SOCKS5）。',
      action: '去启用代理',
    }
  }
  if (entry.notice) {
    return {
      key: `notice:${entry.notice}`,
      badge: '待配置',
      palette: BADGE_STYLE.amber,
      text: `「代理」插件已启用，但尚未完成配置：${entry.notice}`,
      action: '去配置代理',
    }
  }
  if (entry.state === 'failed') {
    return {
      key: `failed:${entry.error ?? ''}`,
      badge: '异常',
      palette: BADGE_STYLE.red,
      text: `「代理」插件启动失败${entry.error ? `：${entry.error}` : ''}，请前往插件页检查。`,
      action: '去查看',
    }
  }
  if (entry.state !== 'active') {
    return {
      key: `state:${entry.state}`,
      badge: '启动中',
      palette: BADGE_STYLE.blue,
      text: '「代理」插件正在准备中，就绪后会自动接管 Discord REST、Gateway WebSocket 与媒体下载。',
      action: '查看插件',
    }
  }
  return {
    key: 'active',
    badge: '已启用',
    palette: BADGE_STYLE.green,
    text: '已启用内置「代理」插件，Discord 的 REST API、Gateway WebSocket 与附件下载均自动通过它连接。',
    action: '代理设置',
  }
}

function ProxyStatusBanner({ proxyStatus }) {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gap: 6,
      padding: '12px 14px',
      minWidth: 0,
    },
  },
  h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '6px 10px',
      flexWrap: 'wrap',
      minWidth: 0,
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
    h('span', { className: 'text-sm font-medium text-theme', style: { whiteSpace: 'nowrap', flexShrink: 0 } }, '网络代理'),
    pill(proxyStatus.badge, proxyStatus.palette),
  ),
  proxyStatus.action && h('a', {
    href: '#plugins',
    className: 'text-xs text-pink-500 hover:underline',
    style: { flexShrink: 0, fontWeight: 500, whiteSpace: 'nowrap' },
  }, proxyStatus.action)),
  h('p', { className: 'text-theme-secondary', style: mutedStyle }, proxyStatus.text))
}

function IntentTipBanner() {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: { padding: '12px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6, minWidth: 0 },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 8px', flexWrap: 'wrap', minWidth: 0 } },
    h('span', { className: 'text-xs font-semibold text-theme' }, '权限提示：Privileged Gateway Intents'),
    pill('MESSAGE_CONTENT', BADGE_STYLE.blue),
  ),
  h('p', { className: 'text-theme-secondary', style: mutedStyle },
    '在 Discord Developer Portal → 应用 → Bot → Privileged Gateway Intents 中，请务必开启 ',
    h('strong', null, 'MESSAGE CONTENT INTENT'),
    '（否则服务器频道收不到正文，或连接返回 4014 错误）；若开启「接收成员变动事件」，还需同时打开 ',
    h('strong', null, 'SERVER MEMBERS INTENT'),
    '。'))
}

function DiscordLogo({ size = 48 }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 512 512',
    width: size,
    height: size,
    style: { display: 'block', flexShrink: 0, borderRadius: size >= 44 ? 12 : '9999px' },
    'aria-hidden': 'true',
  },
  h('rect', { width: '512', height: '512', rx: '112', fill: '#5865F2' }),
  h('path', {
    fill: '#FFFFFF',
    transform: 'translate(81.5 124) scale(5.5)',
    d: 'M40.575 0C39.9562 1.09866 39.4006 2.2352 38.8954 3.397C34.0967 2.67719 29.2096 2.67719 24.3982 3.397C23.9057 2.2352 23.3374 1.09866 22.7186 0C18.2104 0.770324 13.8157 2.12155 9.64839 4.02841C1.38951 16.2652 -0.845688 28.1863 0.265599 39.9432C5.10222 43.517 10.5197 46.2447 16.2909 47.9874C17.5916 46.2447 18.7407 44.3883 19.7257 42.4562C17.8568 41.7616 16.0509 40.8903 14.3208 39.88C14.7755 39.5517 15.2175 39.2107 15.6468 38.8824C25.7873 43.6559 37.5316 43.6559 47.6847 38.8824C48.1141 39.236 48.5561 39.577 49.0107 39.88C47.2806 40.9029 45.4748 41.7616 43.5931 42.4688C44.5781 44.4009 45.7273 46.2573 47.028 48C52.7991 46.2573 58.2167 43.5422 63.0533 39.9684C64.3666 26.3299 60.8055 14.5099 53.6452 4.04104C49.4905 2.13418 45.0959 0.782952 40.5876 0.0252565L40.575 0ZM21.1401 32.7072C18.0209 32.7072 15.4321 29.8785 15.4321 26.3804C15.4321 22.8824 17.9199 20.041 21.1275 20.041C24.3351 20.041 26.886 22.895 26.8354 26.3804C26.7849 29.8658 24.3224 32.7072 21.1401 32.7072ZM42.1788 32.7072C39.047 32.7072 36.4834 29.8785 36.4834 26.3804C36.4834 22.8824 38.9712 20.041 42.1788 20.041C45.3864 20.041 47.9246 22.895 47.8741 26.3804C47.8236 29.8658 45.3611 32.7072 42.1788 32.7072Z',
  }))
}

function BotStatusCard({ bots }) {
  if (!bots.length) return null
  return h('div', { className: 'card', style: { padding: subCardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
      h('span', { className: 'text-sm font-semibold text-theme' }, '连接状态'),
      bots.length > 1 && h('span', { className: 'text-theme-muted', style: { ...mutedStyle, whiteSpace: 'nowrap' } }, `${bots.length} 个机器人`),
    ),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10, minWidth: 0 } },
      bots.map((bot) => {
        const badge = statusOf(bot.status)
        const displayName = bot.name && bot.name !== bot.selfId ? bot.name : `机器人 ${bot.selfId}`
        return h('div', {
          key: bot.sid,
          className: 'bg-theme-item rounded-xl',
          style: { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', minWidth: 0 },
        },
        bot.avatar
          ? h('img', {
            src: bot.avatar,
            alt: displayName,
            style: { width: 40, height: 40, borderRadius: '9999px', objectFit: 'cover', flexShrink: 0 },
          })
          : h(DiscordLogo, { size: 40 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', {
            className: 'text-sm font-medium text-theme',
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, displayName),
          h('div', { className: 'text-xs text-theme-muted', style: { marginTop: 2, overflowWrap: 'anywhere', minWidth: 0 } }, `ID: ${bot.selfId}`),
        ),
        pill(badge.label, badge))
      }),
    ),
    bots.length > 1 && h('p', { className: 'text-theme-muted', style: mutedStyle },
      '当前运行了多个 Discord 机器人条目；下方配置对应第一个条目，其余条目请在「插件」页管理。'),
  )
}

function useConnectionTest(value, proxyKey) {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const available = !!plugin && !plugin.disabled && plugin.state === 'active'
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState(null)

  const token = value?.token ?? ''
  const endpoint = value?.endpoint ?? ''
  const gatewayUrl = value?.gatewayUrl ?? ''

  useEffect(() => {
    setResult(null)
  }, [token, endpoint, gatewayUrl, proxyKey])

  const testConnection = async () => {
    if (!value || testing || !available) return
    setTesting(true)
    setResult(null)
    try {
      const data = await ctx.api('/api/discord/test', { method: 'POST', body: { config: value } })
      setResult({ ok: true, data })
      ctx.toast(`连接成功：${data.username ? `@${data.username}` : data.name || data.id}`)
    } catch (e) {
      const message = e instanceof Error ? e.message : '连接测试失败'
      setResult({ ok: false, message })
      ctx.toast(message, 'error')
    } finally {
      setTesting(false)
    }
  }

  return { available, testing, result, testConnection }
}

function TestResultNotice({ result, value }) {
  if (!result) return null
  if (!result.ok) return h('p', { role: 'alert', style: errorStyle }, result.message)
  const missingMsgContent = value?.messageContent !== false && result.data?.hasMessageContentIntent === false
  const missingMembers = value?.guildMembers === true && result.data?.hasGuildMembersIntent === false
  return h('div', {
    role: 'status',
    'aria-live': 'polite',
    className: 'bg-theme-item rounded-xl',
    style: { padding: '10px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 },
  },
  h('p', { style: { ...mutedStyle, color: 'rgb(22 163 74)', fontWeight: 500 } },
    `连接成功：${formatBotIdentity(result.data)}`),
  missingMsgContent && h('p', { style: { ...mutedStyle, color: 'rgb(217 119 6)' } },
    '提示：检测到该应用尚未开启 MESSAGE CONTENT INTENT，请到 Discord Developer Portal → Bot 页面打开，否则网关连接会因 4014 断开。'),
  missingMembers && h('p', { style: { ...mutedStyle, color: 'rgb(217 119 6)' } },
    '提示：检测到该应用尚未开启 SERVER MEMBERS INTENT，请到 Developer Portal 打开后再启用「接收成员变动事件」。'))
}

function AdvancedSettings({ proxyStatus, formProps, hasAdvancedError }) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (hasAdvancedError) setOpen(true)
  }, [hasAdvancedError])

  return h('section', {
    className: 'rounded-xl border border-theme-divider',
    style: { overflow: 'hidden', minWidth: 0 },
  },
  h('button', {
    type: 'button',
    'aria-expanded': open,
    onClick: () => setOpen(prev => !prev),
    className: 'text-theme hover:bg-theme-item',
    style: {
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: accordionHeaderPadding,
      background: 'transparent',
      border: 0,
      cursor: 'pointer',
      textAlign: 'left',
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '2px 10px', flexWrap: 'wrap', flex: 1, minWidth: 0 } },
    h('span', { className: 'text-sm font-semibold text-theme' }, '高级设置'),
    h('span', { className: 'text-theme-muted', style: mutedStyle }, 'API / Gateway 地址、斜杠指令与媒体缓存'),
  ),
  h('span', { className: 'text-theme-muted', style: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 } },
    h(Chevron, { open }))),
  open && h('div', {
    className: 'border-t border-theme-divider',
    style: { padding: accordionBodyPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 },
  },
  h('div', { style: sectionStack },
    h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '网络'),
    h(ProxyStatusBanner, { proxyStatus }),
    h(SchemaForm, formProps(['endpoint', 'gatewayUrl'])),
  ),
  h('div', {
    className: 'border-t border-theme-divider',
    style: { paddingTop: 18, ...sectionStack },
  },
  h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '消息与指令'),
  h(SchemaForm, formProps(['slash', 'mediaMaxSize', 'mediaCacheDays'])))))
}

function DiscordFormBody({ schema, value, onChange, errors, onClearSecret, proxyStatus }) {
  const hasAdvancedError = Boolean(errors && ADVANCED_FIELDS.some(field => errors[field]))

  const formProps = fields => ({
    schema,
    value,
    onChange,
    errors,
    fields,
    ...(onClearSecret ? { onClearSecret } : {}),
  })

  return h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18, minWidth: 0 } },
    h(ProxyStatusBanner, { proxyStatus }),
    h(IntentTipBanner),
    h('div', { style: sectionStack },
      h(SchemaForm, formProps(['token', 'messageContent', 'guildMembers'])),
    ),
    h(AdvancedSettings, { proxyStatus, formProps, hasAdvancedError }),
  )
}

/** Custom editor for the 插件 page config dialog. */
function DiscordConfigEditor({ value, onChange, schema, errors }) {
  const plugins = usePlugins()
  const proxyStatus = useMemo(() => describeProxyPlugin(plugins), [plugins])
  return h(DiscordFormBody, { schema, value, onChange, errors, proxyStatus })
}

function DiscordSettings() {
  const config = usePluginConfig()
  const bots = useBots()
  const plugins = usePlugins()
  const proxyStatus = useMemo(() => describeProxyPlugin(plugins), [plugins])
  const discordBots = (bots ?? []).filter(bot => bot.platform === 'discord')
  const test = useConnectionTest(config.value, proxyStatus.key)

  const onSubmit = (event) => {
    event.preventDefault()
    if (!config.value || config.saving) return
    void config.save()
  }

  return h('div', { style: stack },
    h(BotStatusCard, { bots: discordBots }),
    h('form', { className: 'card', style: { padding: cardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 }, onSubmit },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '10px 16px',
          flexWrap: 'wrap',
          minWidth: 0,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12, flex: '1 1 280px', minWidth: 0 } },
        h(DiscordLogo, { size: 44 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('h3', { className: 'text-lg font-semibold text-theme', style: { margin: 0, overflowWrap: 'anywhere' } }, 'Discord'),
          h('p', { className: 'text-sm text-theme-secondary', style: { margin: '4px 0 0', overflowWrap: 'anywhere' } },
            '用 Bot Token 接入 Discord 机器人，插件和 Satori 客户端可以在服务器频道、子区与私信里收发消息'),
        ),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 14px', flexWrap: 'wrap', maxWidth: '100%', paddingTop: 2 } },
        LINKS.map(link => h('a', {
          key: link.href,
          href: link.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'text-sm text-pink-500 hover:underline',
          style: { display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' },
        }, link.label)),
      )),
      config.error
        ? h('p', { role: 'alert', style: errorStyle }, `加载配置失败：${config.error}`)
        : !config.value
          ? h('p', { className: 'text-sm text-theme-muted', style: { margin: '12px 0' } }, '正在加载配置…')
          : h(DiscordFormBody, {
            schema: config.schema,
            value: config.value,
            onChange: config.setValue,
            errors: config.errors,
            onClearSecret: config.clearSecret,
            proxyStatus,
          }),
      h(TestResultNotice, { result: test.result, value: config.value }),
      config.errors?.[''] && h('p', { role: 'alert', style: errorStyle }, config.errors['']),
      config.value && !config.error && h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' },
      },
      h('button', {
        type: 'button',
        onClick: test.testConnection,
        disabled: test.testing || config.saving || !test.available,
        title: test.available
          ? '用当前表单配置测试连通性（自动跟随全局「代理」插件），无需先保存'
          : '启用并加载本插件后可测试连接',
        className: 'btn-glass',
        style: iconBtnStyle,
      },
      h(Icon, { name: 'radio', size: 16 }),
      test.testing ? '正在测试连接…' : '测试连接'),
      h('button', {
        type: 'submit',
        disabled: config.saving,
        className: 'btn-primary',
        style: actionBtnStyle,
      }, config.saving ? '保存中…' : '保存设置')),
    ),
  )
}

/** @type {import('@luckylillia-dev/plugin-sdk/webui').WebUIPlugin} */
export default function apply(ctx) {
  ctx.config(DiscordConfigEditor)
  ctx.page({
    id: 'discord',
    title: 'Discord',
    icon: 'radio',
    component: DiscordSettings,
    order: 14,
    settings: true,
  })
}
