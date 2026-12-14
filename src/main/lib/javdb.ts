import { promises as fs } from 'node:fs'
import path from 'node:path'
import { net } from 'electron'
import type { JavdbDetail, Settings, Video } from '../../shared/types'
import { extractBaseCode, extractCode, normalizeManualCode } from '../../shared/code'
import { postersCacheDir } from './images'
import { getDispatcher } from './proxy'

export interface JavdbResult {
  uid: string
  code: string
  title: string
  posterUrl: string
}

const BASE = 'https://javdb.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

/** 清洗 genre 名称：
 *  - 剔除尾部的数字计数（`【多人】5` → `多人`；`剧情12` → `剧情`）
 *  - 剔除方括号/圆括号包裹的数字段（`[5]`、`(3)`）
 *  - 跳过纯分隔符（`/`、`-`、`|`、`*`）和空串、过短串 */
export function cleanGenreName(raw: string): string | null {
  let s = raw.trim()
  // 去掉尾部数字计数
  s = s.replace(/\s*\d+\s*$/, '')
  // 去掉方括号/圆括号包裹的纯数字（【5】/[5]/(5)）
  // 注意：括号必须是必需的，否则会把标签里的数字一并删掉（如「4K」→「K」、「4小時以上作品」）
  s = s.replace(/[【\[(（]\s*\d+\s*[】\])）]/g, '')
  // 去掉全角括号包裹但不含实质内容的残留（如「多人」→ 保留，「」→ 去掉）
  s = s.replace(/[【】\[\]()（）]/g, '')
  s = s.trim()
  if (!s) return null
  // 纯符号/单字符
  if (/^[\s\/\-|*·,，。、.]+$/.test(s)) return null
  if (s.length < 2) return null
  return s
}

// 代理出口统一由 src/main/lib/proxy.ts 提供（getDispatcher），支持 http/https/socks4/socks5/system。

// 注意：extractCode 2026-08-30 统一从 src/shared/code.ts re-export（修域名前缀 bug），
// 原 javdb.ts 内部独立实现的 `m[0]` 形式的 CODE_RE 已删除，避免 main/renderer 两侧语义漂移。
export { extractCode }

/** 单个搜索结果条目：<a href="/v/UID" class="box" title="..."> ... <img ... src="POSTER"> ... <strong>CODE</strong> ... </a> */
const ITEM_RE =
  /<a href="\/v\/([A-Za-z0-9]+)" class="box"[^>]*>[\s\S]*?<img[^>]*src="(https?:\/\/[^"]+)"[\s\S]*?<div class="video-title"><strong>([^<]+)<\/strong>/g

const LOGIN_PAGE_RE = /<title>\s*登入\s*\|/i

function isLoginPageHtml(html: string): boolean {
  return LOGIN_PAGE_RE.test(html) && !/class="box"/.test(html)
}

// 匿名会话 Cookie：JavDB 首页会给无 Cookie 请求下发会话 Cookie（如 _jdb_session），
// 携带它即可正常搜索/打开详情页。用户手填的 Cookie 始终优先；匿名会话在内存里缓存 1 小时。
let anonCookie = ''
let anonCookieAt = 0
const ANON_COOKIE_TTL = 60 * 60 * 1000

function cookieHeaderFrom(res: Response): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] }
  let lines: string[] = []
  try {
    if (typeof headers.getSetCookie === 'function') lines = headers.getSetCookie()
  } catch {
    /* 回退到 get('set-cookie') */
  }
  if (!lines.length) {
    const raw = res.headers.get('set-cookie')
    if (raw) lines = [raw]
  }
  const pairs: string[] = []
  const seen = new Set<string>()
  for (const line of lines) {
    // 只取 name=value（丢弃 Path/Expires 等属性；undici 合并多条时按逗号拆分也安全）
    for (const part of line.split(/,(?=\s*[A-Za-z0-9!#$%&'*+\-.^_`|~]+=)/)) {
      const first = part.split(';')[0].trim()
      const eq = first.indexOf('=')
      if (eq <= 0) continue
      const name = first.slice(0, eq).trim()
      if (seen.has(name)) continue
      seen.add(name)
      pairs.push(first)
    }
  }
  return pairs.join('; ')
}

/** 获取/刷新 JavDB 匿名会话 Cookie（失败静默返回已有缓存或空串） */
async function fetchAnonCookie(settings: Settings, force = false): Promise<string> {
  if (!force && anonCookie && Date.now() - anonCookieAt < ANON_COOKIE_TTL) return anonCookie
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12000)
  try {
    const res = await fetch(BASE + '/', {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      signal: ctrl.signal,
      dispatcher: getDispatcher(settings)
    })
    const cookie = cookieHeaderFrom(res)
    if (cookie) {
      anonCookie = cookie
      anonCookieAt = Date.now()
    }
    // 释放响应体，避免连接挂起
    try {
      await res.body?.cancel()
    } catch {
      /* 忽略 */
    }
    return anonCookie
  } catch {
    return anonCookie
  } finally {
    clearTimeout(timer)
  }
}

async function fetchJavdbTextOnce(
  url: string,
  cookie: string,
  settings: Settings
): Promise<{ ok: boolean; status: number; html: string }> {
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Referer: BASE + '/'
  }
  if (cookie) headers.Cookie = cookie
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12000)
  try {
    const res = await fetch(url, {
      headers,
      signal: ctrl.signal,
      dispatcher: getDispatcher(settings)
    })
    if (!res.ok) {
      try {
        await res.body?.cancel()
      } catch {
        /* 忽略 */
      }
      return { ok: false, status: res.status, html: '' }
    }
    // JavDB 部分页面是 Big5/GBK（如繁体搜索结果），不是 UTF-8。
    // Node 的 res.text() 默认按 UTF-8 解码，遇到 Big5 中文会全部 mojibake（如「戀情沉賽」乱码）。
    // 修复：读 Content-Type charset → 兜底扫 HTML <meta charset> → 默认 utf-8。
    const buf = await res.arrayBuffer()
    const ct = res.headers.get('content-type') || ''
    const ctCharset = (ct.match(/charset=([\w-]+)/i)?.[1] || '').toLowerCase()
    // 用 UTF-8 偷看前 2KB，找 <meta charset>
    const peek = new TextDecoder('utf-8', { fatal: false }).decode(buf.slice(0, 2048))
    const metaMatch =
      peek.match(/<meta[^>]+charset=["']?([\w-]+)/i) ||
      peek.match(/<meta[^>]+content=["'][^"']*charset=([\w-]+)/i)
    const metaCharset = (metaMatch?.[1] || '').toLowerCase()
    let charset = (ctCharset || metaCharset || 'utf-8').toLowerCase()
    if (charset === 'gb2312') charset = 'gbk'
    let html: string
    try {
      html = new TextDecoder(charset).decode(buf)
    } catch {
      html = new TextDecoder('utf-8').decode(buf)
    }
    return { ok: true, status: res.status, html }
  } finally {
    clearTimeout(timer)
  }
}

async function getText(url: string, settings: Settings): Promise<string> {
  const userCookie = settings.javdbCookie.trim()
  // 未配置 Cookie 时先自动获取匿名会话 Cookie；配置了则优先使用用户 Cookie
  const primary = userCookie || (await fetchAnonCookie(settings))
  const first = await fetchJavdbTextOnce(url, primary, settings)
  if (first.ok && !isLoginPageHtml(first.html)) return first.html

  // 用户 Cookie 失效/被要求登录，或匿名会话失效：刷新匿名会话再试一次
  const anon = await fetchAnonCookie(settings, true)
  if (anon && anon !== primary) {
    const retry = await fetchJavdbTextOnce(url, anon, settings)
    if (retry.ok && !isLoginPageHtml(retry.html)) return retry.html
    if (!retry.ok) throw new Error(`HTTP ${retry.status}`)
    return retry.html
  }
  if (!first.ok) throw new Error(`HTTP ${first.status}`)
  return first.html
}

/**
 * 按番号搜索 javdb.com，返回第一个番号精确匹配的结果（含海报 URL）。
 * 无匹配或请求失败返回 null。
 */
export async function searchJavdb(
  code: string,
  settings: Settings,
  onError?: (m: string) => void
): Promise<JavdbResult | null> {
  const codeNorm = code.trim().toUpperCase()
  if (!codeNorm) {
    onError?.('番号为空')
    return null
  }
  const url = `${BASE}/search?q=${encodeURIComponent(codeNorm)}&f=all`
  let html: string
  try {
    html = await getText(url, settings)
    console.log(`[search] ${codeNorm} len=${html.length} preview=${html.slice(0, 250).replace(/\s+/g, ' ')}`)
  } catch (e) {
    console.log(`[search] ${codeNorm} getText FAILED: ${(e as Error)?.message || e}`)
    onError?.(`JavDB 请求失败：${(e as Error)?.message || e}`)
    return null
  }
  // 2026-12 起 JavDB 对无登录态/失效 Cookie 的搜索请求会返回登录页（而非空结果）
  if (/<title>\s*登入\s*\|/i.test(html) && !/class="box"/.test(html)) {
    onError?.('JavDB 需要登录 Cookie（当前 JavDB Cookie 为空或已失效，请重新从浏览器复制）')
    return null
  }
  const items: JavdbResult[] = []
  let m: RegExpExecArray | null
  ITEM_RE.lastIndex = 0
  while ((m = ITEM_RE.exec(html)) !== null) {
    const [, uid, posterUrl, strong] = m
    items.push({ uid, code: strong.trim().toUpperCase(), title: '', posterUrl })
  }
  // 精确匹配番号（个别标题里番号在 strong 中带空格/点，做宽容归一）
  const target = codeNorm.replace(/[.\s]/g, '')
  const hit =
    items.find((i) => i.code.replace(/[.\s]/g, '') === target) ??
    items.find((i) => i.code.includes(target)) ??
    items[0]
  if (!hit) {
    onError?.(`JavDB 搜索无结果：${codeNorm}（可能被风控或需 Cookie）`)
    return null
  }
  return { ...hit, title: hit.code }
}

/** 把任意远程图片下载到本地缓存目录（带 javdb Referer，走代理），返回本地路径。
 *  onFail 仅在需要下载且失败时回调一次（给出失败原因**代码**，前端按语言翻译成人话）；
 *  代码：invalid-url / http-403 / http-<status> / too-small / timeout / cert / network。缓存命中/成功不回调 */
export async function cacheRemoteImage(
  remoteUrl: string,
  key: string,
  _settings: Settings,
  referer: string = BASE,
  onFail?: (reason: string) => void
): Promise<string | null> {
  const safe = key.replace(/[^A-Za-z0-9_-]/g, '_')
  const out = path.join(postersCacheDir(), `${safe}.jpg`)
  try {
    await fs.access(out)
    return out // 已有缓存
  } catch {
    /* 需要下载 */
  }
  // URL 校验：空串 / 相对路径 / 非 http(s) 协议直接跳过，避免 new URL / net.fetch 抛 Invalid URL。
  if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) {
    console.log(`[cacheRemoteImage] ${safe} skip invalid URL ${JSON.stringify(remoteUrl)}`)
    onFail?.('invalid-url')
    return null
  }
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
  }
  // DMM 图床被 Chromium 网络安全策略判定为跨站 Referer 不合法，直接去掉 Referer。
  let isDmm = false
  try {
    isDmm = /\.dmm\.co\.jp$/i.test(new URL(remoteUrl).hostname)
  } catch {
    isDmm = false
  }
  if (!isDmm) headers.Referer = referer + '/'
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15000)
  try {
    // v2.2.14-fix：Node fetch 的 TLS 指纹会被 DMM 图床拦截；改用 Electron Chromium 网络栈下载图片。
    let res: Response
    try {
      res = await net.fetch(remoteUrl, { headers, signal: ctrl.signal })
    } catch (e) {
      const msg = String((e as Error)?.message || e)
      // 部分图床（实测 image.mgstage.com）会对跨站详情页 Referer 直接中断请求（ERR_BLOCKED_BY_CLIENT），
      // 去掉 Referer 重试一次即可正常返回（对应 JavBus 的 MGStage 系列截图）。
      if (headers.Referer && /ERR_BLOCKED_BY_CLIENT/i.test(msg)) {
        const retryHeaders = { ...headers }
        delete retryHeaders.Referer
        res = await net.fetch(remoteUrl, { headers: retryHeaders, signal: ctrl.signal })
      } else {
        throw e
      }
    }
    if (!res.ok) {
      console.log(`[cacheRemoteImage] ${key} HTTP ${res.status} ${remoteUrl}`)
      onFail?.(res.status === 403 ? 'http-403' : `http-${res.status}`)
      return null
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length < 1000) {
      console.log(`[cacheRemoteImage] ${key} too small ${buf.length}B ${remoteUrl}`)
      onFail?.('too-small')
      return null
    }
    await fs.mkdir(postersCacheDir(), { recursive: true })
    await fs.writeFile(out, buf)
    return out
  } catch (e) {
    const msg = String((e as Error)?.message || e)
    console.log(`[cacheRemoteImage] ${key} error ${msg} ${remoteUrl}`)
    const reason = /abort|timeout/i.test(msg)
      ? 'timeout'
      : /cert|ssl/i.test(msg)
        ? 'cert'
        : 'network'
    onFail?.(reason)
    return null
  } finally {
    clearTimeout(timer)
  }
}
/** 把海报下载到本地缓存目录，返回本地路径；失败返回 null */
async function cachePoster(
  code: string,
  posterUrl: string,
  settings: Settings
): Promise<string | null> {
  const safe = code.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()
  return cacheRemoteImage(posterUrl, `javdb-${safe}`, settings)
}

/** 为某条视频抓取 javdb 封面并缓存，返回本地路径；失败返回 null */
export async function fetchJavdbPosterForVideo(
  video: Video,
  settings: Settings
): Promise<string | null> {
  // 搜索源优先级：番号（title）→ 外文件夹名 → 文件名。
  // 视频文件名通常带字幕组/制作组广告，外文件夹名干净得多。
  // **关键**：先 extractCode 拿到番号（可能是 HUNTA-468CD2 这种连写），再 extractBaseCode
  // 剥常见后缀（-CD/-PART/-DISC/-A/-B 或末尾数字），得到 HUNTA-468。
  // JavDB/JavBus 上没有 HUNTA-468CD2 这个番号，只有 HUNTA-468，必须剥。
  const rawCode = extractCode(video.title || video.folderName || video.fileName || '')
  const code = extractBaseCode(rawCode) || rawCode
  if (!code) return null
  const hit = await searchJavdb(code, settings)
  if (!hit) return null
  return cachePoster(hit.code, hit.posterUrl, settings)
}

// ========== 详情页抓取 ==========

/**
 * 把 javdb 详情页 HTML 解析为结构化元数据。
 * 不发起网络；只做解析。供测试和复用。
 */
export function parseJavdbDetailHtml(html: string, fallbackCode: string): JavdbDetail {
  // 封面：<img ... class="video-cover" ... src="...">
  const coverMatch = html.match(/<img[^>]+class="[^"]*video-cover[^"]*"[^>]+src="([^"]+)"/)
    || html.match(/src="(https?:\/\/[^"]+)"[^>]+class="[^"]*video-cover/)
  const cover = coverMatch ? coverMatch[1] : undefined

  // 完整标题
  const titleMatch = html.match(/<strong[^>]*class="[^"]*current-title[^"]*"[^>]*>([\s\S]*?)<\/strong>/)
  const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : ''

  // 元数据键值对：<div class="panel-block"><strong>KEY:</strong> VALUE</div>
  // 每行是独立的 panel-block，值以 </div> 结束；旧回退里没有 </div> 终止符，
  // 遇到「演員」行（后面是 review 按钮而不是下一个 <strong>）会把整页剩余内容都吞进来。
  const meta: Record<string, string> = {}
  const metaRe =
    /<strong[^>]*>([^<]+?)(?:[::]\s*<\/strong>)\s*([\s\S]*?)(?=<strong[^>]*>[^<]+?[::]?\s*<\/strong>|<br\s*\/?|<\/li>|<\/div>)/g
  let mm: RegExpExecArray | null
  while ((mm = metaRe.exec(html)) !== null) {
    const key = mm[1].trim()
    const val = mm[2]
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (key && val && !['關於', '熱搜'].includes(key)) meta[key] = val
  }
  // 页面可能有繁體/简体两套标签，统一取值
  const metaVal = (...keys: string[]): string | undefined => {
    for (const k of keys) if (meta[k]) return meta[k]
    return undefined
  }

  // 番号：<strong>SONE-560</strong>（首个独立 strong，通常是页头的番号）
  // 跳过 current-title 和「關於」「熱搜」
  const codeMatch = html.match(/<strong[^>]*>\s*([A-Z]{2,}[-_][A-Z0-9]+)\s*<\/strong>/)
  const code = (metaVal('番號', '番号') || codeMatch?.[1] || fallbackCode).trim()

  // 演员解析（女优 / 男演员）
  // 新版 JavDB（2026-12 实测）不再在演员名后输出 ♀/♂ 符号，而是给链接加性别 class：
  //   <a class="actor-female" href="/actors/UID">NAME</a>
  // 旧版结构（符号在演员行某处）仍保留兼容：页面没有 actor-female/actor-male 时，
  // 按文档顺序把 ♀/♂ 符号与演员链接 zip 配对。
  const actressSet: string[] = []
  const addActress = (raw: string) => {
    const name = raw.trim()
    if (name && !actressSet.includes(name)) actressSet.push(name)
  }
  const labelRe = /<strong[^>]*>(?:演員|演员)\s*[:：]?\s*<\/strong>/i
  const labelMatch = labelRe.exec(html)
  if (labelMatch) {
    const sectionStart = labelMatch.index + labelMatch[0].length
    const rest = html.slice(sectionStart)
    // 演员行是单个 panel-block，截到该行 </div> 或 10000 字符上限，避免误吃页面其他区域的 /actors/ 链接
    const closeIdx = rest.indexOf('</div>')
    const sectionLen = closeIdx > 0 && closeIdx < 10000 ? closeIdx : Math.min(rest.length, 10000)
    const section = rest
      .slice(0, sectionLen)
      .replace(/&#9792;|&#x2640;/g, '♀') // ♀
      .replace(/&#9794;|&#x2642;/g, '♂') // ♂

    const linkRe = /href="\/actors\/([A-Za-z0-9]+)"[^>]*>([^<]+)<\/a>/g
    const links: string[] = []
    let lm: RegExpExecArray | null
    while ((lm = linkRe.exec(section)) !== null) {
      const name = lm[2].trim()
      if (name) links.push(name)
    }

    const useGenderClass = /\bclass=["'][^"']*\bactor-(?:female|male)\b[^"']*["']/i.test(section)
    if (useGenderClass) {
      let femaleCount = 0
      let maleCount = 0
      const anchorRe = /<a\b([^>]*)>([^<]+)<\/a>/g
      let am: RegExpExecArray | null
      while ((am = anchorRe.exec(section)) !== null) {
        const attrs = am[1] || ''
        if (!/href="\/actors\/[A-Za-z0-9]+"/.test(attrs)) continue
        const name = am[2].trim()
        if (!name) continue
        if (/\bclass=["'][^"']*\bactor-female\b[^"']*["']/i.test(attrs)) {
          addActress(name)
          femaleCount++
        } else if (/\bclass=["'][^"']*\bactor-male\b[^"']*["']/i.test(attrs)) {
          maleCount++
        }
      }
      console.log(
        `[parse] ${fallbackCode} label=true sectionLen=${section.length} links=${links.length} ` +
        `genderClass female=${femaleCount} male=${maleCount} actresses=[${actressSet.join(',')}]`
      )
    } else {
      const symbolRe = /[♀♂]/g
      const symbols: string[] = []
      let sm: RegExpExecArray | null
      while ((sm = symbolRe.exec(section)) !== null) symbols.push(sm[0])
      for (let i = 0; i < links.length && i < symbols.length; i++) {
        if (symbols[i] === '♀') addActress(links[i])
      }
      console.log(
        `[parse] ${fallbackCode} label=true sectionLen=${section.length} ` +
        `links=${links.length} symbols=${symbols.length} actresses=[${actressSet.join(',')}]`
      )
    }
  } else {
    console.log(`[parse] ${fallbackCode} label NOT FOUND`)
  }

  // 类别：新版为「類別」panel-block 里的 /tags?c5=110 链接；
  // 旧版为 /tags/xxx 或 /genres/xxx。必须限定在「類別」行内解析，
  // 否则全页扫描会命中导航栏的 /tags/uncensored?c10=1 等菜单项（無碼/歐美/FC2/動漫）。
  const genresSet = new Set<string>()
  const addGenre = (raw: string) => {
    const clean = cleanGenreName(raw)
    if (clean) genresSet.add(clean)
  }
  const catLabelRe = /<strong[^>]*>(?:類別|类别)\s*[:：]?\s*<\/strong>/i
  const catMatch = catLabelRe.exec(html)
  if (catMatch) {
    const rest = html.slice(catMatch.index + catMatch[0].length)
    const closeIdx = rest.indexOf('</div>')
    const section = rest.slice(0, closeIdx > 0 ? closeIdx : Math.min(rest.length, 2000))
    const tagLinkRe = /<a\b[^>]*href="[^"]*\/(?:tags|genres)[^"]*"[^>]*>([^<]+)<\/a>/g
    let tm: RegExpExecArray | null
    while ((tm = tagLinkRe.exec(section)) !== null) addGenre(tm[1])
  }
  if (genresSet.size === 0) {
    // 兜底：全页新版 /tags?c\d+= 链接（不会命中导航栏 /tags/xxx 路径）
    const newTagRe = /<a\b[^>]*href="[^"]*\/tags\?c\d+=[^"]*"[^>]*>([^<]+)<\/a>/g
    let tm: RegExpExecArray | null
    while ((tm = newTagRe.exec(html)) !== null) addGenre(tm[1])
  }
  if (genresSet.size === 0) {
    // 兜底：旧版 /tags/xxx、/genres/xxx，过滤导航栏常见菜单项
    const NAV_TAGS = new Set(['有碼', '無碼', '歐美', 'FC2', '動漫', '排行榜', '演員', '系列', '片商'])
    const oldTagRe = /<a\b[^>]*href="[^"]*\/(?:tags|genres)\/[^"]*"[^>]*>([^<]+)<\/a>/g
    let tm: RegExpExecArray | null
    while ((tm = oldTagRe.exec(html)) !== null) {
      const raw = tm[1].trim()
      if (!NAV_TAGS.has(raw)) addGenre(raw)
    }
  }
  const genres = [...genresSet]

  // 评分：新版页面值为「4.14分, 由2071人評價」，只保留数值部分，
  // 避免下游 parseFloat(replace(/[^0-9.]/g,'')) 把评价人数拼进分数。
  const ratingRaw = metaVal('評分', '评分')
  const rating = ratingRaw ? ratingRaw.match(/\d+(?:\.\d+)?/)?.[0] ?? ratingRaw : undefined

  // 关键截图（大图）：samples/<xx>/<UID>_l_<N>.jpg
  const samples: string[] = []
  const seenN = new Set<string>()
  const sampleRe = /https?:\/\/c[0-9]\.jdbstatic\.com\/samples\/[a-z0-9]{2}\/([A-Za-z0-9]+)_l_(\d+)\.jpg/g
  let sm: RegExpExecArray | null
  while ((sm = sampleRe.exec(html)) !== null) {
    const key = `${sm[1]}_${sm[2]}`
    if (seenN.has(key)) continue
    seenN.add(key)
    samples.push(sm[0])
  }

  return {
    uid: '',
    code,
    title,
    cover,
    date: metaVal('日期'),
    duration: metaVal('時長', '时长'),
    director: metaVal('導演', '导演'),
    studio: metaVal('片商'),
    series: metaVal('系列'),
    rating,
    genres,
    actors: actressSet,
    actresses: actressSet,
    samples,
    parseVer: 2,
    source: 'javdb',
    fetchedAt: Date.now()
  }
}

/**
 * 按番号抓取 javdb 详情页元数据。先搜索拿到 UID，再拉 /v/<UID> 解析。
 * 抓取后**把封面和所有样本图都下载到本地缓存**，返回的 JavdbDetail 中 cover/samples 都是本地绝对路径
 * —— 渲染层用 lm:// 协议加载，避开 javdb CDN 的反盗链 403，也能被隐私护盾自动模糊。
 */
export async function fetchJavdbDetail(
  code: string,
  settings: Settings,
  onError?: (m: string) => void,
  /** v2.6.5：true = 手工输入的番号，自动提取失败时直接采用（避免数字开头番号被判无番号） */
  manual = false
): Promise<JavdbDetail | null> {
  const codeNorm = extractCode(code) || (manual ? normalizeManualCode(code) : '')
  if (!codeNorm) {
    // 「无法识别番号」属正常结果（静默，不算网络失败，避免批量误停）
    return null
  }
  const hit = await searchJavdb(codeNorm, settings, onError)
  if (!hit) return null
  const url = `${BASE}/v/${hit.uid}`
  let html: string
  try {
    html = await getText(url, settings)
  } catch (e) {
    onError?.(`JavDB 详情页请求失败：${(e as Error)?.message || e}`)
    return null
  }
  let detail: JavdbDetail
  try {
    detail = parseJavdbDetailHtml(html, hit.code)
    detail.uid = hit.uid
  } catch {
    return null
  }

  // 把远程图片下载到本地缓存（并行）。失败的跳过。
  const samplesTotal = detail.samples.length
  const sampleErrors: string[] = []
  const tasks: Promise<string | null>[] = []
  if (detail.cover) {
    tasks.push(cacheRemoteImage(detail.cover, `javdb-cover-${hit.uid}`, settings))
  } else {
    tasks.push(Promise.resolve(null))
  }
  detail.samples.forEach((url, i) => {
    tasks.push(cacheRemoteImage(url, `javdb-sample-${hit.uid}-${i}`, settings, BASE, (reason) => sampleErrors.push(reason)))
  })
  // 把远程图片下载到本地缓存（并行）。失败的跳过，绝不把远程 URL 写回 JavdbDetail
  // （远程 URL 经 posterUrl 透传会让 Chromium 直接请求 javdb CDN 触发 403 反盗链）
  const results = await Promise.all(tasks)
  const [coverLocal, ...sampleLocals] = results
  return {
    ...detail,
    cover: coverLocal || undefined,
    // v2.2.14：保留解析出的原始总数，供前端区分「本来就没图」与「下载失败」
    samplesTotal,
    // 失败原因（去重），供前端提示
    sampleErrors: [...new Set(sampleErrors)],
    samples: sampleLocals.filter((p): p is string => !!p)
  }
}
