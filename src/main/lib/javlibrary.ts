import { BrowserWindow, session } from 'electron'
import type { JavdbDetail, Settings } from '../../shared/types'
import { extractBaseCode, normalizeManualCode } from '../../shared/code'
import { extractCode, cacheRemoteImage, cleanGenreName } from './javdb'

/**
 * JavLibrary（https://www.javlibrary.com）
 *
 * 2026-12 实测：
 * - 站点全站处于 Cloudflare 托管验证（Turnstile/Managed Challenge）之后，Node fetch / net.fetch 直连
 *   一律 403 "Just a moment..." / "请稍候…"，且响应体里没有真实内容。
 * - 隐藏的 Electron BrowserWindow 使用 **原生 Electron User-Agent**（绝不能改写成 Chrome UA，否则
 *   Cloudflare 会因 UA 与 UA-CH 不一致判定为伪造并卡在验证页）能自动通过验证（首次约 10 秒，
 *   cf_clearance 写入 defaultSession 后后续加载约 3-5 秒）。
 * - 新版页面详情链接不再是 `/cn/?v=xxxxx`，而是搜索结果里的 `./<随机ID>.html`；
 *   详情页元数据结构也改为 `<div id="video_date">` 等容器，截图容器改为 `<div class="previewthumbs">`。
 *   解析器同时兼容新旧两种结构。
 */

/** JavLibrary 主站（英文界面；cn 前缀是中文界面，页面结构一致） */
const BASE = 'https://www.javlibrary.com'

function base(): string {
  return BASE
}

/** 清洗图片地址：补全协议相对 URL（//img100...） */
function normUrl(raw: string): string {
  const u = (raw || '').trim()
  if (u.startsWith('//')) return 'https:' + u
  return u
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 把 HTML 片段转为纯文本（去标签、解码常见实体、压缩空白） */
function textOf(fragment: string): string {
  return (fragment || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/** 取详情页某个 `<div id="video_xxx">` 区块的 HTML（到 end 注释或下一个 video_ 区块为止） */
function pickSection(html: string, id: string): string {
  const marker = `id="${id}"`
  const idx = html.indexOf(marker)
  if (idx < 0) return ''
  const rest = html.slice(idx)
  const endComment = rest.indexOf('<!-- end of')
  let end = endComment > 0 ? endComment : rest.length
  const nextDiv = rest.indexOf('<div id="video_', 10)
  if (nextDiv > 0 && nextDiv < end) end = nextDiv
  return rest.slice(0, Math.min(end, 4000))
}

/** 从 item 区块里取右侧值单元格（`<td class="text">...</td>` 或第二个 `<td>`） */
function cellHtml(section: string): string {
  if (!section) return ''
  const m = section.match(/<td[^>]*class="[^"]*\btext\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i)
  if (m) return m[1]
  const tds = [...section.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
  return tds.length >= 2 ? tds[1][1] : ''
}

function pick(html: string, re: RegExp): string {
  const m = html.match(re)
  return m ? m[1].trim() : ''
}

function pickAll(html: string, re: RegExp): string[] {
  const out: string[] = []
  const g = html.matchAll(re)
  for (const m of g) {
    const v = m[1]?.trim()
    if (v) out.push(v)
  }
  return [...new Set(out)]
}

/** 是否为详情页 HTML（而非搜索列表页/验证页） */
function isDetailHtml(html: string): boolean {
  return /id="video_title"/.test(html) || /id="video_jacket_img"/.test(html)
}

/**
 * 从搜索结果页 HTML 中挑选对应番号的详情页链接。
 * 新版：`<div class="video"...><a href="./javmeyd4tq.html" title="SONE-560 ...">`
 * 旧版：`<a href="/cn/?v=xxxxx">`
 */
export function extractJavLibraryDetailUrl(
  html: string,
  pageUrl: string,
  code: string
): string | null {
  const target = code.trim().toUpperCase()
  const candidates: Array<{ url: string; title: string }> = []

  const anchorRe = /<a\b[^>]*href="([^"]+)"[^>]*title="([^"]*)"/g
  let m: RegExpExecArray | null
  while ((m = anchorRe.exec(html)) !== null) {
    const href = m[1]
    const title = textOf(m[2])
    const isNewDetail = /(?:^\.\/|\/)[A-Za-z0-9]+\.html(?:$|[?#])/.test(href)
    const isOldDetail = /[?&]v=[A-Za-z0-9]+/.test(href)
    if (!isNewDetail && !isOldDetail) continue
    try {
      const abs = new URL(href, pageUrl || base() + '/cn/').toString()
      candidates.push({ url: abs, title })
    } catch {
      /* 跳过非法 URL */
    }
  }

  // 旧版搜索结果页没有 title 属性：退回按 /cn/?v=xxxx 匹配
  if (candidates.length === 0) {
    const oldMatch = html.match(/href="(\/cn\/\?v=[A-Za-z0-9]+)"/)
    if (oldMatch) {
      try {
        return new URL(oldMatch[1], pageUrl || base() + '/cn/').toString()
      } catch {
        return null
      }
    }
  }

  const hit =
    candidates.find((c) => c.title.toUpperCase() === target) ??
    candidates.find((c) => c.title.toUpperCase().startsWith(target + ' ')) ??
    candidates.find((c) => c.title.toUpperCase().includes(target)) ??
    candidates[0]
  return hit?.url ?? null
}

/**
 * 把 JavLibrary 详情页 HTML 解析为 JavdbDetail（字段对齐 javdb/javbus，便于下游统一消费）。
 * 不发起网络；只做解析，供测试和复用。
 */
export function parseJavLibraryDetailHtml(html: string, code: string): JavdbDetail {
  // 标题（新版：<div id="video_title"><h3 class="post-title text"><a ...>TITLE</a></h3>；旧版：<div class="video_title"><h3><a>...）
  const titleSection = pickSection(html, 'video_title')
  const h3Match =
    titleSection.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) ||
    html.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)
  let cleanTitle = h3Match ? textOf(h3Match[1]) : ''
  if (!cleanTitle) cleanTitle = code

  // 封面（<img id="video_jacket_img" ... src="...">）
  const cover = normUrl(
    pick(html, /id="video_jacket_img"[^>]*src="([^"]+)"/) ||
      pick(html, /id="video_jacket_img"[^>]*src='([^']+)'/) ||
      pick(html, /src="([^"]+)"[^>]*id="video_jacket_img"/) ||
      pick(html, /src='([^']+)'[^>]*id="video_jacket_img"/)
  )

  // 日期 / 时长 / 导演 / 制作商 / 发行商 / 系列：按详情页 item 区块解析（不依赖页面语言标签）
  const dateSection = pickSection(html, 'video_date')
  const date =
    textOf(cellHtml(dateSection)) ||
    pick(html, /class="date">([^<]+)<\/a>/) ||
    pick(html, /class="date"[^>]*>([^<]+)</) ||
    undefined

  const lengthSection = pickSection(html, 'video_length')
  const duration = textOf(cellHtml(lengthSection)) || undefined

  const directorSection = pickSection(html, 'video_director')
  const director =
    textOf(cellHtml(directorSection)) ||
    textOf(pickSection(html, 'video_director')) ||
    undefined

  const makerSection = pickSection(html, 'video_maker')
  const labelSection = pickSection(html, 'video_label')
  const studio =
    textOf(cellHtml(makerSection)) ||
    textOf(cellHtml(labelSection)) ||
    undefined

  const seriesSection = pickSection(html, 'video_series')
  const series = textOf(cellHtml(seriesSection)) || undefined

  // 评分（<span class="score">(6.60)</span> 或 <span class="score">8.5</span>）
  const ratingRaw =
    pick(html, /<span class="score"[^>]*>([^<]+)<\/span>/) ||
    pick(html, /id="video_review"[\s\S]*?<span class="score"[^>]*>([^<]+)<\/span>/)
  const rating = ratingRaw ? ratingRaw.replace(/^[（(]\s*/, '').replace(/\s*[)）]$/, '').trim() : undefined

  // 演员（新版：<div id="video_cast"><span class="cast"><span class="star"><a>NAME</a>；旧版：<span class="cast"><a>NAME</a>）
  const castSection = pickSection(html, 'video_cast')
  let actors: string[] = []
  if (castSection) {
    actors = pickAll(castSection, /<span[^>]*class="[^"]*\bcast\b[^"]*"[^>]*>[\s\S]*?<a[^>]*>([^<]+)<\/a>/g)
    if (actors.length === 0) {
      actors = pickAll(castSection, /<a\b[^>]*href="[^"]*vl_star[^"]*"[^>]*>([^<]+)<\/a>/g)
    }
  }
  if (actors.length === 0) {
    actors = pickAll(html, /<span class="cast"[^>]*>\s*<a[^>]*>([^<]+)<\/a>/g)
  }

  // 类别（<div id="video_genres"><span class="genre"><a>标签</a>；清洗过滤脏标签）
  const genreSection = pickSection(html, 'video_genres')
  let genreNames: string[] = []
  if (genreSection) {
    genreNames = pickAll(genreSection, /<a\b[^>]*>([^<]+)<\/a>/g)
  }
  if (genreNames.length === 0) {
    genreNames = pickAll(html, /<span[^>]*class="[^"]*\bgenre\b[^"]*"[^>]*>[\s\S]*?<a[^>]*>([^<]+)<\/a>/g)
  }
  const genres = genreNames
    .map((g) => cleanGenreName(g))
    .filter((g): g is string => !!g && g.length >= 2)

  // 截图（新版：<div class="previewthumbs"><a href="https://pics.dmm.co.jp/.../xxxjp-1.jpg"><img ...>；
  //        旧版：<div id="video_pics"> 内的 img）
  const sampleSet = new Set<string>()
  const addSample = (raw: string) => {
    const u = normUrl(raw)
    if (/^https?:\/\//i.test(u)) sampleSet.add(u)
  }
  const previewMatch = html.match(/<div[^>]*class="[^"]*\bpreviewthumbs\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
  if (previewMatch) {
    for (const am of previewMatch[1].matchAll(/<a\b[^>]*href="([^"]+)"/g)) addSample(am[1])
    if (sampleSet.size === 0) {
      for (const im of previewMatch[1].matchAll(/<img\b[^>]*src="([^"]+)"/g)) addSample(im[1])
    }
  }
  if (sampleSet.size === 0) {
    const picsMatch = html.match(/<div[^>]*id="video_pics"[^>]*>([\s\S]*?)<\/div>/i)
    if (picsMatch) {
      for (const am of picsMatch[1].matchAll(/<a\b[^>]*href="([^"]+)"/g)) addSample(am[1])
      if (sampleSet.size === 0) {
        for (const im of picsMatch[1].matchAll(/<img\b[^>]*src="([^"]+)"/g)) addSample(im[1])
      }
    }
  }
  const samples = [...sampleSet]

  return {
    uid: code,
    code,
    title: cleanTitle,
    cover: cover || undefined,
    date: date || undefined,
    duration,
    director: director || undefined,
    studio: studio || undefined,
    series: series || undefined,
    rating: rating || undefined,
    genres,
    actors,
    actresses: actors, // JavLibrary 无 ♀/♂ 区分，全部视作演员
    samples,
    parseVer: 2,
    source: 'javlibrary',
    fetchedAt: Date.now()
  }
}

/** 单次抓取使用的隐藏浏览器窗口（每次抓取结束即销毁，避免常驻窗口干扰主窗口/退出流程） */
class JavLibraryBrowser {
  private win: BrowserWindow | null = null

  private ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win
    this.win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      skipTaskbar: true,
      webPreferences: {
        // 复用 defaultSession：代理配置（applyProxyToSession）对这里同样生效，cf_clearance 也能持久复用
        session: session.defaultSession,
        backgroundThrottling: false
      }
    })
    // 页面内广告 target=_blank 不允许弹出新窗口
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    try {
      this.win.webContents.setAudioMuted(true)
    } catch {
      /* 忽略 */
    }
    return this.win
  }

  /**
   * 在隐藏窗口中加载 URL，等待 Cloudflare 验证自动完成并拿到真实页面 HTML。
   * 关键：绝不改写 User-Agent —— Electron 原生 UA 才能通过 Cloudflare Turnstile。
   */
  async load(url: string, timeoutMs = 35000): Promise<{ html: string; url: string }> {
    const win = this.ensure()
    const wc = win.webContents
    let loadErr = ''
    try {
      await win.loadURL(url)
    } catch (e) {
      // Cloudflare 自动跳转/刷新时 loadURL 可能以 ERR_ABORTED 拒绝，继续轮询页面状态即可
      loadErr = String((e as Error)?.message || e)
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await wait(500)
      let st: { title: string; html: string; url: string; ready: string } | null = null
      try {
        st = await wc.executeJavaScript(
          "({ title: document.title || '', html: document.documentElement ? document.documentElement.outerHTML : '', url: location.href, ready: document.readyState })"
        )
      } catch {
        continue // 页面正在跳转，执行上下文被销毁
      }
      if (!st || !st.html || st.html.length < 500) continue
      const inChallenge = /Just a moment|请稍候|請稍候|正在进行安全验证|正在進行安全驗證|Attention Required|Checking your browser|安全验证|安全驗證|cf-browser-verification|challenge-platform/i.test(
        st.title || ''
      )
      if (!inChallenge && st.ready === 'complete') {
        return { html: st.html, url: st.url || url }
      }
    }
    throw new Error(
      loadErr && !/ERR_ABORTED/i.test(loadErr)
        ? loadErr
        : '加载超时（Cloudflare 人机验证未通过，请检查网络/代理后重试）'
    )
  }

  dispose(): void {
    try {
      if (this.win && !this.win.isDestroyed()) this.win.destroy()
    } catch {
      /* 忽略 */
    }
    this.win = null
  }
}

// 模块级串行队列：同一时刻只创建一个隐藏窗口，避免并发抓取互相抢占
let fetchChain: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = fetchChain.then(task, task)
  fetchChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/** 按番号抓取 JavLibrary 详情（搜索 → 详情页 → 解析 → 本地化封面/截图） */
export async function fetchJavLibraryDetail(
  code: string,
  settings: Settings,
  onError?: (m: string) => void,
  /** v2.3.12：true = 手工输入的番号，自动提取失败时直接采用（详见 javapi.ts 同名参数注释） */
  manual = false
): Promise<JavdbDetail | null> {
  // 与 javbus 一致：先归一番号（KSJK013 → KSJK-013 → base code）
  const autoCode = extractBaseCode(extractCode(code)) || extractCode(code)
  const codeNorm = autoCode || (manual ? normalizeManualCode(code) : '')
  if (!codeNorm) return null

  return enqueue(async () => {
    const browser = new JavLibraryBrowser()
    try {
      const searchUrl = `${base()}/cn/vl_searchbyid.php?keyword=${encodeURIComponent(codeNorm)}`
      const first = await browser.load(searchUrl, 50000)

      let detailHtml: string
      let detailUrl: string
      if (isDetailHtml(first.html)) {
        // 搜索结果唯一时站点直接 302 到详情页
        detailHtml = first.html
        detailUrl = first.url || searchUrl
      } else {
        const link = extractJavLibraryDetailUrl(first.html, first.url || searchUrl, codeNorm)
        if (!link) {
          // 「搜索无结果」正常静默（同 javdb/javbus 约定）
          console.log(`[javlibrary] ${codeNorm} no result (htmlLen=${first.html.length})`)
          return null
        }
        console.log(`[javlibrary] ${codeNorm} detail link ${link}`)
        const page = await browser.load(link, 40000)
        if (!isDetailHtml(page.html)) {
          onError?.(`JavLibrary 详情页未找到影片信息：${codeNorm}`)
          return null
        }
        detailHtml = page.html
        detailUrl = page.url || link
      }
      console.log(`[javlibrary] ${codeNorm} detail ${detailUrl} htmlLen=${detailHtml.length}`)

      const detail = parseJavLibraryDetailHtml(detailHtml, codeNorm)

      // 本地化图片（封面 + 截图），失败跳过
      const sampleUrls = detail.samples.slice(0, 20)
      const samplesTotal = sampleUrls.length
      const sampleErrors: string[] = []
      const tasks: Promise<string | null>[] = []
      if (detail.cover) {
        tasks.push(cacheRemoteImage(detail.cover, `javlibrary-cover-${codeNorm}`, settings, base()))
      } else {
        tasks.push(Promise.resolve(null))
      }
      sampleUrls.forEach((url, i) => {
        tasks.push(
          cacheRemoteImage(url, `javlibrary-sample-${codeNorm}-${i}`, settings, base(), (reason) =>
            sampleErrors.push(reason)
          )
        )
      })
      const results = await Promise.all(tasks)
      const [coverLocal, ...sampleLocals] = results
      console.log(
        `[javlibrary] ${codeNorm} actresses=${detail.actresses?.length ?? 0} genres=${detail.genres.length} ` +
          `cover=${coverLocal ? 'OK' : 'null'} samples=${sampleLocals.filter(Boolean).length}/${samplesTotal}`
      )
      return {
        ...detail,
        cover: coverLocal ?? detail.cover,
        // 保留解析出的原始总数，与失败原因（去重）一起供前端提示
        samplesTotal,
        sampleErrors: [...new Set(sampleErrors)],
        samples: sampleLocals.filter((x): x is string => !!x)
      }
    } catch (e) {
      onError?.(`JavLibrary 请求失败：${(e as Error)?.message || e}`)
      return null
    } finally {
      browser.dispose()
    }
  })
}
