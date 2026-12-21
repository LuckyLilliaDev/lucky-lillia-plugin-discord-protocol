import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { h } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { DiscordApi } from '../src/api.js'
import { CommandButtons } from '../src/buttons.js'
import { decodeElements, decodeText, type DecodeContext, type GuildMeta } from '../src/decode.js'
import { escapeMarkdown, MessageEncoder, splitMarkdown, type EncoderHost } from '../src/encode.js'
import { MediaStore } from '../src/media.js'
import { ButtonStyle, ComponentType, type DiscordMessage } from '../src/types.js'
import { BOT_ID, FakeDiscord, TOKEN } from './fakeDiscord.js'

describe('Discord Satori decode', () => {
  it('decodes markdown formatting, mentions, channels, links, and bot @mention with exact selfId', () => {
    const guilds = new Map<string, GuildMeta>([
      ['1001', { id: '1001', name: 'Guild', roles: new Map([['9009', { id: '9009', name: 'Mods' }]]) }],
    ])
    const ctx: DecodeContext = { selfId: BOT_ID, guilds }
    const elements = decodeText(
      `<@!${BOT_ID}> **bold** *italic* __under__ ~~strike~~ ||secret|| \`code\` [docs](https://example.com) <#100001> <@&9009> @everyone @here`,
      {
        guildId: '1001',
        mentions: [{ id: BOT_ID, username: 'LilliaBot', global_name: 'Lillia' }],
      },
      ctx,
    )
    const rendered = elements.join('')
    expect(rendered).toContain(`<at id="${BOT_ID}" name="Lillia"/>`)
    expect(rendered).toContain('<b>bold</b>')
    expect(rendered).toContain('<i>italic</i>')
    expect(rendered).toContain('<u>under</u>')
    expect(rendered).toContain('<s>strike</s>')
    expect(rendered).toContain('<spl>secret</spl>')
    expect(rendered).toContain('<code>code</code>')
    expect(rendered).toContain('<a href="https://example.com">docs</a>')
    expect(rendered).toContain('<sharp id="100001"/>')
    expect(rendered).toContain('<at role="9009" name="Mods"/>')
    expect(rendered).toContain('<at type="all"/>')
    expect(rendered).toContain('<at type="here"/>')
  })

  it('decodes fenced code blocks without parsing markdown inside them', () => {
    const elements = decodeText('before ```ts\nconst x = **not_bold**\n``` after', {}, { selfId: BOT_ID })
    expect(elements).toHaveLength(3)
    expect(elements[1].type).toBe('pre')
    expect(elements[1].attrs.lang).toBe('ts')
    expect(elements[1].children[0].attrs.content).toBe('const x = **not_bold**')
  })

  it('always places <quote> first before text, attachments, and stickers', async () => {
    const msg: DiscordMessage = {
      id: 'm2',
      channel_id: 'c1',
      guild_id: 'g1',
      author: { id: 'u1', username: 'alice' },
      content: `<@${BOT_ID}> /ping`,
      timestamp: new Date().toISOString(),
      mentions: [{ id: BOT_ID, username: 'LilliaBot' }],
      message_reference: { message_id: 'm1' },
      attachments: [
        { id: 'a1', filename: 'pic.png', content_type: 'image/png', size: 10, url: 'https://cdn.example/pic.png' },
        { id: 'a2', filename: 'clip.mp4', content_type: 'video/mp4', size: 20, url: 'https://cdn.example/clip.mp4' },
        { id: 'a3', filename: 'voice.ogg', content_type: 'audio/ogg', size: 30, url: 'https://cdn.example/voice.ogg' },
        { id: 'a4', filename: 'report.pdf', content_type: 'application/pdf', size: 40, url: 'https://cdn.example/report.pdf' },
      ],
      sticker_items: [
        { id: 'st1', name: 'Wave', format_type: 1 },
        { id: 'st2', name: 'Lottie', format_type: 3 },
      ],
    }

    const elements = await decodeElements(msg, { selfId: BOT_ID })
    expect(elements[0].type).toBe('quote')
    expect(elements[0].attrs.id).toBe('m1')
    expect(elements[1].type).toBe('at')
    expect(elements[1].attrs.id).toBe(BOT_ID)
    expect(elements.some(e => e.type === 'img' && e.attrs.title === 'pic.png')).toBe(true)
    expect(elements.some(e => e.type === 'video' && e.attrs.title === 'clip.mp4')).toBe(true)
    expect(elements.some(e => e.type === 'audio' && e.attrs.title === 'voice.ogg')).toBe(true)
    expect(elements.some(e => e.type === 'file' && e.attrs.title === 'report.pdf')).toBe(true)
    expect(elements.some(e => e.type === 'img' && e.attrs.title === 'Wave')).toBe(true)
    expect(elements.some(e => e.type === 'text' && e.attrs.content === '[贴纸 Lottie]')).toBe(true)
  })
})

describe('Discord Satori encode & MediaStore', () => {
  let app: TestApp
  let discord: FakeDiscord
  let warnings: string[]
  let host: EncoderHost

  beforeEach(async () => {
    discord = new FakeDiscord()
    await discord.start()
    app = await createTestApp()
    warnings = []
    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
    host = {
      api,
      http: app.ctx.std.http,
      buttons: new CommandButtons(),
      decodeContext: { selfId: BOT_ID },
      warn: m => warnings.push(m),
    }
  })

  afterEach(async () => {
    await app.dispose()
    await discord.stop()
  })

  it('encodes markdown, raw <markdown>, mentions, channels, quote, and escapes plain text', async () => {
    const encoder = new MessageEncoder(host, 'c1')
    await encoder.send([
      h('quote', { id: 'm0' }),
      h('at', { id: '42' }),
      h.text(' hello_world '),
      h('b', {}, 'bold'),
      h.text(' '),
      h('i', {}, 'italic'),
      h.text(' '),
      h('u', {}, 'under'),
      h.text(' '),
      h('s', {}, 'strike'),
      h.text(' '),
      h('spl', {}, 'spoiler'),
      h.text(' '),
      h('code', {}, 'x = 1'),
      h('a', { href: 'https://example.com' }, 'link'),
      h('sharp', { id: 'c2' }),
      h('at', { role: 'r1' }),
      h('at', { type: 'all' }),
      h('at', { type: 'here' }),
      h('markdown', { content: '\n**raw_md**' }),
    ])

    const req = discord.requests.find(r => r.path === '/channels/c1/messages')!
    expect(req.json.message_reference).toEqual({ message_id: 'm0', fail_if_not_exists: false })
    expect(req.json.content).toContain('<@42>')
    expect(req.json.content).toContain(escapeMarkdown('hello_world'))
    expect(req.json.content).toContain('**bold**')
    expect(req.json.content).toContain('*italic*')
    expect(req.json.content).toContain('__under__')
    expect(req.json.content).toContain('~~strike~~')
    expect(req.json.content).toContain('||spoiler||')
    expect(req.json.content).toContain('`x = 1`')
    expect(req.json.content).toContain('[link](https://example.com)')
    expect(req.json.content).toContain('<#c2>')
    expect(req.json.content).toContain('<@&r1>')
    expect(req.json.content).toContain('@everyone')
    expect(req.json.content).toContain('@here')
    expect(req.json.content).toContain('**raw_md**')
  })

  it('uploads attachments via multipart payload_json + files[n] from base64, HTTP, and local files', async () => {
    discord.routes.set('GET /cdn/sample.txt', () => ({
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from('http-data'),
    }))
    const tempDir = await mkdtemp(path.join(tmpdir(), 'discord-test-'))
    const localFile = path.join(tempDir, 'local.bin')
    await writeFile(localFile, Buffer.from('local-bytes'))

    try {
      const encoder = new MessageEncoder(host, 'c1')
      await encoder.send([
        h.text('See files'),
        h('img', { src: `base64://${Buffer.from('png-bytes').toString('base64')}`, title: 'pic.png', mime: 'image/png' }),
        h('file', { src: `${discord.endpoint}/cdn/sample.txt` }),
        h('file', { src: localFile }),
      ])

      const req = discord.requests.find(r => r.path === '/channels/c1/messages')!
      expect(req.multipart).toBeDefined()
      expect(req.json.content).toBe('See files')
      expect(req.json.attachments).toHaveLength(3)
      expect(req.json.attachments.map((a: any) => a.filename)).toEqual(['pic.png', 'sample.txt', 'local.bin'])
      expect(req.multipart!.files['files[0]'].data.toString()).toBe('png-bytes')
      expect(req.multipart!.files['files[1]'].data.toString()).toBe('http-data')
      expect(req.multipart!.files['files[2]'].data.toString()).toBe('local-bytes')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('encodes <card>, <message forward>, and <button>/<button-group> ActionRows', async () => {
    const longCommand = '/run ' + 'x'.repeat(120)
    const encoder = new MessageEncoder(host, 'c1')
    await encoder.send([
      h('card', { title: 'LuckyLillia', url: 'https://example.com', desc: 'Discord protocol', image: 'https://example.com/a.png' }),
      h('button-group', {}, [
        h('button', { type: 'link', href: 'https://discord.com' }, 'Open'),
        h('button', { type: 'action', id: 'act:1' }, 'Click'),
        h('button', { text: '/help' }, 'Help'),
        h('button', { text: longCommand }, 'Long'),
      ]),
    ])

    const req = discord.requests.find(r => r.path === '/channels/c1/messages')!
    expect(req.json.embeds).toEqual([{
      title: 'LuckyLillia',
      url: 'https://example.com',
      description: 'Discord protocol',
      image: { url: 'https://example.com/a.png' },
    }])
    expect(req.json.components).toHaveLength(1)
    expect(req.json.components[0].type).toBe(ComponentType.ACTION_ROW)
    const btns = req.json.components[0].components
    expect(btns[0]).toMatchObject({ type: ComponentType.BUTTON, style: ButtonStyle.LINK, label: 'Open', url: 'https://discord.com' })
    expect(btns[1]).toMatchObject({ type: ComponentType.BUTTON, style: ButtonStyle.SECONDARY, label: 'Click', custom_id: 'act:1' })
    expect(btns[2]).toMatchObject({ type: ComponentType.BUTTON, style: ButtonStyle.PRIMARY, label: 'Help' })
    expect(host.buttons.decode(btns[2].custom_id)).toBe('/help')
    expect(btns[3].custom_id.length).toBeLessThanOrEqual(100)
    expect(host.buttons.decode(btns[3].custom_id)).toBe(longCommand)

    // Forwarded messages render as Embeds preserving author info
    const fwdEncoder = new MessageEncoder(host, 'c1')
    await fwdEncoder.send([
      h('message', { forward: true }, [
        h('message', {}, [h('author', { name: 'Alice' }), h.text('Hi')]),
        h('message', {}, [h('author', { name: 'Bob' }), h.text('Hello')]),
      ]),
    ])
    const fwdReq = discord.requests.filter(r => r.path === '/channels/c1/messages').at(-1)!
    expect(fwdReq.json.embeds).toEqual([
      { author: { name: 'Alice' }, description: 'Hi' },
      { author: { name: 'Bob' }, description: 'Hello' },
    ])

    // Button-only message gets invisible non-empty content so Discord does not reject with 50006
    const btnOnly = new MessageEncoder(host, 'c1')
    await btnOnly.send([h('button', { type: 'action', id: 'only' }, 'Press')])
    const btnOnlyReq = discord.requests.filter(r => r.path === '/channels/c1/messages').at(-1)!
    expect(btnOnlyReq.json.content).toBe('\u200b')
    expect(btnOnlyReq.json.components).toHaveLength(1)
  })

  it('splits >2000 char messages cleanly while balancing fenced code blocks', () => {
    const code = '```js\n' + 'const line = 1234567890;\n'.repeat(120) + '```'
    const chunks = splitMarkdown(code, 2000)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000)
      const fences = chunk.match(/```/g) ?? []
      expect(fences.length % 2).toBe(0)
    }
  })

  it('downloads attachments via MediaStore into file:// cache, enforces size cap, and cleans expired files', async () => {
    discord.routes.set('GET /cdn/photo.png', () => ({
      headers: { 'content-type': 'image/png' },
      body: Buffer.from('fake-png-content'),
    }))
    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
    const store = new MediaStore(api, () => app.ctx.storage.dir('bot', `discord:${BOT_ID}`), 1, m => warnings.push(m))

    const fileUrl = await store.url({
      id: 'att1',
      filename: 'photo.png',
      size: 16,
      url: `${discord.endpoint}/cdn/photo.png`,
    })
    expect(fileUrl).toMatch(/^file:\/\//)
    // Cached second lookup should not hit HTTP again
    const cachedUrl = await store.url({
      id: 'att1',
      filename: 'photo.png',
      size: 16,
      url: `${discord.endpoint}/cdn/photo.png`,
    })
    expect(cachedUrl).toBe(fileUrl)
    expect(discord.requests.filter(r => r.path === '/cdn/photo.png')).toHaveLength(1)

    // Oversized file skipped
    const tooBig = await store.url({
      id: 'att2',
      filename: 'huge.bin',
      size: 5 * 1024 * 1024,
      url: `${discord.endpoint}/cdn/photo.png`,
    })
    expect(tooBig).toBeUndefined()

    // Expired file removed by cleanup
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await utimes(fileURLToPath(fileUrl!), oldTime, oldTime)
    await store.cleanup(7)
    // After cleanup, next request downloads again
    await store.url({
      id: 'att1',
      filename: 'photo.png',
      size: 16,
      url: `${discord.endpoint}/cdn/photo.png`,
    })
    expect(discord.requests.filter(r => r.path === '/cdn/photo.png')).toHaveLength(2)
  })
})
