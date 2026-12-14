import { Agent, EnvHttpProxyAgent, ProxyAgent, type Dispatcher } from 'undici'
import { SocksClient } from 'socks'
import { session } from 'electron'
import type { ProxyMode, Settings } from '../../shared/types'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

export { UA }

/**
 * 按 Settings 构建 undici Dispatcher（代理出口）。
 * - none：不走代理，返回 undefined
 * - system：用 Electron Chromium 的 session.resolveProxy 解析系统代理（Windows 注册表里的
 *   Internet Settings，Clash/v2rayN 等"系统代理"就写在那里），解析失败或为 DIRECT 时才回退
 *   到 HTTP_PROXY / HTTPS_PROXY 环境变量（undici EnvHttpProxyAgent）。
 *   仅靠 EnvHttpProxyAgent 只能读环境变量，从资源管理器启动的应用通常没有这些变量 → 直连失败。
 * - http / https：标准 CONNECT 代理（ProxyAgent）
 * - socks4 / socks5：用 socks 包建立隧道，再交给 undici Agent 的自定义 connect
 * 结果按配置缓存，避免每次请求都 new 一个 Agent。
 */
let cacheKey = ''
let cacheDispatcher: Dispatcher | undefined = undefined

// ---- 系统代理解析状态 ----
let sysResolved = false
let sysInfo = ''
let sysDispatcher: Dispatcher | undefined = undefined
let sysResolving: Promise<void> | null = null

function buildSocksAgent(type: 4 | 5, host: string, port: number, user?: string, pass?: string): Dispatcher {
  return new Agent({
    // 参数用 any：undici 的 AgentConnectOptions 与 socks 返回值类型不完全对齐，运行时行为正确
    connect: async (opts: any) => {
      const { socket } = await SocksClient.createConnection({
        proxy: { host, port, type, userId: user || undefined, password: pass || undefined },
        command: 'connect',
        destination: { host: opts.hostname, port: Number(opts.port) }
      })
      return socket
    }
  })
}

function envProxyDispatcher(): Dispatcher | undefined {
  const hasEnv = !!(
    process.env.HTTP_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.https_proxy
  )
  return hasEnv ? new EnvHttpProxyAgent() : undefined
}

/** 把 Chromium resolveProxy 返回串（如 "PROXY 127.0.0.1:10808; DIRECT"）转成 undici Dispatcher */
function dispatcherFromChromiumProxy(info: string): Dispatcher | undefined {
  const parts = (info || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) return undefined
  // 第一个条目是 Chromium 选定的最优项；DIRECT 在最前 = 直连
  if (/^DIRECT$/i.test(parts[0])) return undefined
  for (const part of parts) {
    if (/^DIRECT$/i.test(part)) continue
    const m = part.match(/^(PROXY|HTTP|HTTPS|SOCKS5|SOCKS4)\s+(\[[^\]]+\]|[^:\s]+):(\d+)$/i)
    if (!m) continue
    const kind = m[1].toUpperCase()
    let host = m[2]
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
    const port = Number(m[3])
    if (!host || !Number.isFinite(port)) continue
    if (kind === 'SOCKS5') return buildSocksAgent(5, host, port)
    if (kind === 'SOCKS4') return buildSocksAgent(4, host, port)
    return new ProxyAgent(`${kind === 'HTTPS' ? 'https' : 'http'}://${host}:${port}`)
  }
  return undefined
}

/**
 * 异步刷新系统代理（必须在 app ready 之后调用；失败会保持未解析，下次 getDispatcher 自动重试）。
 * 系统代理切换后（如 v2rayN 改端口/开关）由 applyRuntimeSettings → applyProxyToSession 重新触发。
 */
export async function refreshSystemProxy(): Promise<void> {
  if (sysResolving) return sysResolving
  sysResolving = (async () => {
    try {
      const info = await session.defaultSession.resolveProxy('https://javdb.com/')
      sysInfo = info
      sysDispatcher = dispatcherFromChromiumProxy(info) ?? envProxyDispatcher()
      sysResolved = true
      // 让 getDispatcher 重新取用解析结果（清缓存 key 不足以触发，直接重置缓存）
      cacheKey = ''
      cacheDispatcher = undefined
    } catch {
      /* session 尚未 ready：保持未解析，下次调用再试 */
    } finally {
      sysResolving = null
    }
  })()
  return sysResolving
}

export function getDispatcher(settings: Settings): Dispatcher | undefined {
  const mode: ProxyMode = settings.proxyMode ?? 'none'
  if (mode === 'system') {
    if (!sysResolved) {
      // 首次调用时懒解析；解析完成前用环境变量兜底
      if (!sysResolving) void refreshSystemProxy()
      return envProxyDispatcher()
    }
    const key = `system|${sysInfo}`
    if (key === cacheKey) return cacheDispatcher
    cacheKey = key
    cacheDispatcher = sysDispatcher
    return cacheDispatcher
  }
  const key = `${mode}|${settings.proxyHost ?? ''}|${settings.proxyPort ?? ''}|${settings.proxyUser ?? ''}|${settings.proxyPass ?? ''}`
  if (key === cacheKey) return cacheDispatcher
  cacheKey = key
  cacheDispatcher = buildDispatcher(mode, settings)
  return cacheDispatcher
}

function buildDispatcher(mode: ProxyMode, s: Settings): Dispatcher | undefined {
  if (mode === 'none') return undefined
  if (mode === 'system') return envProxyDispatcher()

  if (mode === 'http' || mode === 'https') {
    const proto = mode === 'https' ? 'https' : 'http'
    let auth = ''
    if (s.proxyUser) {
      auth = `${encodeURIComponent(s.proxyUser)}:${encodeURIComponent(s.proxyPass)}@`
    }
    const url = `${proto}://${auth}${s.proxyHost}:${s.proxyPort}`
    return new ProxyAgent(url)
  }

  // socks4 / socks5
  const type = mode === 'socks4' ? 4 : 5
  return buildSocksAgent(type, s.proxyHost, Number(s.proxyPort), s.proxyUser, s.proxyPass)
}

/** 仅用于测试连接：返回当前代理配置下能否连通目标（默认 httpbin.org） */
export async function testProxyConnectivity(
  settings: Settings,
  target = 'https://httpbin.org/get'
): Promise<{ ok: boolean; status?: number; error?: string }> {
  if ((settings.proxyMode ?? 'none') === 'system') {
    await refreshSystemProxy()
  }
  const dispatcher = getDispatcher(settings)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12000)
  try {
    const res = await fetch(target, {
      signal: ctrl.signal,
      dispatcher,
      headers: { 'User-Agent': UA, Accept: 'text/html' }
    })
    return { ok: res.ok, status: res.status }
  } catch (err) {
    return { ok: false, error: String(err instanceof Error ? err.message : err).slice(0, 200) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 把代理配置同步到 Electron Chromium session —— 这样 net.fetch（主进程）和渲染进程
 * 的图片请求也会走代理，与 Node.js fetch + undici dispatcher 保持一致。
 * 必须在 app.whenReady() 之后调用（session.defaultSession 此时才可用）。
 */
export function applyProxyToSession(settings: Settings): void {
  try {
    const mode: ProxyMode = settings.proxyMode ?? 'none'
    if (mode === 'none') {
      session.defaultSession.setProxy({ mode: 'direct' })
      return
    }
    if (mode === 'system') {
      // 同步解析系统代理给 Node.js fetch 用的 undici dispatcher（等 setProxy 生效后再解析）
      void session.defaultSession
        .setProxy({ mode: 'system' })
        .then(() => refreshSystemProxy())
        .catch(() => {})
      return
    }
    if (mode === 'http' || mode === 'https') {
      const proto = mode === 'https' ? 'https' : 'http'
      let auth = ''
      if (settings.proxyUser) {
        auth = `${encodeURIComponent(settings.proxyUser)}:${encodeURIComponent(settings.proxyPass)}@`
      }
      const url = `${proto}://${auth}${settings.proxyHost}:${settings.proxyPort}`
      session.defaultSession.setProxy({ proxyRules: url })
      return
    }
    // socks4 / socks5：Chromium 只支持 socks5，socks4 也统一映射为 socks5（三元两边相同，直接写死）
    const socksProto = 'socks5'
    let auth = ''
    if (settings.proxyUser) {
      auth = `${encodeURIComponent(settings.proxyUser)}:${encodeURIComponent(settings.proxyPass)}@`
    }
    const url = `${socksProto}://${auth}${settings.proxyHost}:${settings.proxyPort}`
    session.defaultSession.setProxy({ proxyRules: url })
  } catch {
    /* session 可能尚未 ready，静默跳过；下次 applyRuntimeSettings 会再试 */
  }
}
