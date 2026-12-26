import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { DisplayEntry, JavdbDetail, Video } from '../../../shared/types'
import { hasDocTags, primaryTags, NON_TAG_CATEGORY_NAMES } from '../../../shared/types'
import { posterUrl, placeholderGradient, titleInitial, formatSize, formatDuration, resolveEntryPoster } from '../lib/util'
import { useFrameFallback } from '../lib/frameFallback'
import { api } from '../lib/api'
import Icon from './Icon'
import { toast } from './Toast'
import { t } from '../../../shared/i18n'
import { extractBaseCode } from '../../../shared/code'

interface Props {
  video: Video
  onClose: () => void
  onPlay: (v: Video) => void
  /** 抓取成功回调（用于回写 App 展示数据，下次直接命中本地缓存） */
  onDetailFetched?: (videoId: string, detail: JavdbDetail) => void
  /** 截帧/封面更新回调（用于回写 App 列表态，立即刷新封面）。
   *  previewPaths 为空表示不修改原有预览帧；posterSource 默认 'ffmpeg' */
  onPosterFetched?: (videoId: string, posterPath: string, previewPaths?: string[], posterSource?: string) => void
  /** ffprobe 技术参数读取成功回调（回写持久化） */
  onTechInfoFetched?: (videoId: string, tech: Video['techInfo']) => void
  /** 点击演员/片商/系列/分类 → 请求按该维度筛选并回到首页 */
  onPickFilter?: (f: { type: 'actor' | 'studio' | 'series' | 'category'; value: string }) => void
  /** 点击标签 → 请求按该标签筛选全部影片 */
  onPickTag?: (tag: string) => void
  /** 收藏切换（持久化到视频记录） */
  onToggleFlag?: (id: string, key: 'favorite') => void
  /** 相关推荐条目（同片商/系列/女演员） */
  related?: DisplayEntry[]
  /** 点击相关推荐 → 打开该条目详情 */
  onOpenRelated?: (entry: DisplayEntry) => void
  /** 所属系列 base code（如 HUNTA-468） */
  seriesBase?: string
  /** 同系列全部条目（含当前） */
  seriesMembers?: DisplayEntry[]
  /** {t('detail.edit')}影片信息 */
  onEdit?: (v: Video) => void
  /** 从磁盘删除视频文件（弹二次确认、按需连带删同目录种子文件夹） */
  onDelete?: (v: Video) => void
}

/** 渲染元数据一行（key: value）—— label 左对齐，列宽由最宽 label 自动撑开 */
function MetaRow({
  label,
  value,
  children
}: {
  label: string
  value?: string
  children?: ReactNode
}) {
  if (!value && !children) return null
  return (
    <div className="grid grid-cols-[auto_1fr] gap-x-3 text-sm items-start">
      <span className="text-white/40 whitespace-nowrap pt-0.5">{label}</span>
      <span className="text-white/90 break-all min-w-0">{children ?? value}</span>
    </div>
  )
}

/** 把 ffprobe 技术参数拼成一行可读文本（分辨率 · 编码 · 码率 · 帧率） */
function formatTech(tech?: Video['techInfo']): string | undefined {
  if (!tech) return undefined
  const p: string[] = []
  if (tech.width && tech.height) p.push(`${tech.width}×${tech.height}`)
  if (tech.videoCodec) p.push(tech.videoCodec.toUpperCase())
  if (tech.bitrateKbps) p.push(`${(tech.bitrateKbps / 1000).toFixed(1)} Mbps`)
  if (tech.fps) p.push(`${tech.fps} fps`)
  if (tech.audioCodec) p.push(t('detail.audioCodecLabel', { codec: tech.audioCodec.toUpperCase() }))
  return p.length ? p.join(' · ') : undefined
}

/** 路径比较键：统一分隔符与大小写（Windows 路径大小写不敏感） */
function pathKey(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase()
}

/** 失败原因代码（主进程 cacheRemoteImage 产出）→ 本地化人话。
 *  旧版本持久化的中文原因（如「下载超时」）直接原样透传，避免显示翻译占位符。 */
function renderFailReason(r: string): string {
  if (r === 'invalid-url') return t('detail.screenshotFailReason.invalidUrl')
  if (r === 'http-403') return t('detail.screenshotFailReason.http403')
  const m = /^http-(\d{3})$/.exec(r)
  if (m) return t('detail.screenshotFailReason.httpStatus', { code: m[1] })
  if (r === 'too-small') return t('detail.screenshotFailReason.tooSmall')
  if (r === 'timeout') return t('detail.screenshotFailReason.timeout')
  if (r === 'cert') return t('detail.screenshotFailReason.cert')
  if (r === 'network') return t('detail.screenshotFailReason.network')
  return r
}

export default function VideoDetail({ video, onClose, onPlay, onDetailFetched, onPosterFetched, onTechInfoFetched, onPickFilter, onPickTag, onToggleFlag, related, onOpenRelated, seriesBase, seriesMembers, onEdit, onDelete }: Props) {
  const [detail, setDetail] = useState<Video['javdbDetail']>(video.javdbDetail)
  /** 本地 video 副本：截帧/封面更新后立即反映，不必等父组件重新拉取 */
  const [localVideo, setLocalVideo] = useState<Video>(video)
  /** 封面加载失败（路径失效）时标记，触发截帧兜底 */
  const [coverImgError, setCoverImgError] = useState(false)
  /** 封面缓存失效版本号：手动设封面/重新截帧后 +1，让封面 img 的 lm:// URL 带 ?v= 强制立即刷新；
   *  初始值取自 App 的 coverVersion，重开详情页时与列表端版本一致，避免退回旧缓存 */
  const [posterVersion, setPosterVersion] = useState(video.coverVersion ?? 0)
  /** 预览帧缓存失效版本号：重新截帧后文件路径不变但内容已覆盖，+1 强制刷新 */
  const [previewVersion, setPreviewVersion] = useState(0)
  /** 网站官方截图（本地化路径）归一化集合：用于识别历史数据里被误写入 previewPaths 的重复项 */
  const samplePathKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const u of detail?.samples ?? []) {
      if (u && !/^https?:\/\//.test(u)) keys.add(pathKey(u))
    }
    return keys
  }, [detail?.samples])
  /** 本地 FFmpeg 截帧预览帧：过滤掉与网站官方截图重复的路径（「关键帧预览」已展示，不重复显示） */
  const previewPaths = useMemo(
    () => (localVideo.previewPaths ?? []).filter((p) => !samplePathKeys.has(pathKey(p))),
    [localVideo.previewPaths, samplePathKeys]
  )
  /** 带缓存失效版本号的预览图 URL 列表 */
  const previewUrls = useMemo(
    () => previewPaths.map((url) => posterUrl(url, previewVersion) ?? ''),
    [previewPaths, previewVersion]
  )
  /** 无预览图自动截帧：本次详情页打开中是否已执行过（防止完成/失败后循环重触发） */
  const autoFramedRef = useRef(false)
  useEffect(() => {
    setLocalVideo(video)
    setDetail(video.javdbDetail)
    setCoverImgError(false)
    setPosterVersion(video.coverVersion ?? 0)
    setPreviewVersion(0)
    autoFramedRef.current = false
  }, [video.id])
  /** 手动「补齐信息」进行中（与截帧互不干扰，各自独立 loading） */
  const [fetching, setFetching] = useState(false)
  /** 与 fetching 状态同步的 ref 锁，useEffect 自动补齐和按钮手动补齐互斥 */
  const fetchingRef = useRef(false)
  /** 手动「重新截帧」进行中 */
  const [framing, setFraming] = useState(false)
  /** 手动补齐：无视缓存强制重抓当前作品（多源 JavDB → JavBus）。
   * 无论数据是否与旧缓存一致，只要拿到新数据就弹窗提示已更新 + 来源；失败弹窗说明原因。 */
  const forceFetch = useCallback(async () => {
    if (fetchingRef.current) return
    fetchingRef.current = true
    setFetching(true)
    setError(null)
    try {
      if (localVideo.domestic) {
        // 国产片：不抓 JavDB/JavBus，仅用 ffmpeg 重新截帧（封面 + 预览）
        await handleGenerateFrames()
        return
      }
      const res = await api.videoFetchJavdbDetail(video.id)
      if (res?.ok && res.detail) {
        setDetail(res.detail)
        onDetailFetched?.(video.id, res.detail)
        const src = res.source === 'javbus' ? 'JavBus' : res.source === 'javinfo' ? 'Javinfo' : res.source === 'javapi' ? 'Javapi' : res.source === 'javlibrary' ? 'JavLibrary' : 'JavDB'
        // v2.2.14：截图下载失败（图床被网络封锁）时如实提示，不再假装完全成功
        const total = res.detail.samplesTotal ?? 0
        const got = res.detail.samples?.length ?? 0
        if (total > got) {
          const reasons = [...new Set(res.detail.sampleErrors ?? [])].filter(Boolean)
          const reason = reasons.length > 0 ? reasons.slice(0, 2).map(renderFailReason).join('、') : t('detail.screenshotFailReasonDefault')
          toast({ text: t('detail.infoUpdatedWithScreenshotFail', { source: src, total, fail: total - got, reason }), tone: 'warn', duration: 8000 })
        } else {
          toast({ text: t('detail.infoUpdated', { source: src }), tone: 'ok' })
        }
      } else {
        const reason = res && !res.ok ? res.error : t('app.unknownReason')
        toast({ text: t('detail.refetchFailReason', { reason: reason ?? t('app.unknownReason') }), tone: 'err' })
      }
    } catch (e) {
      toast({ text: t('detail.refetchFailError', { error: (e as Error)?.message ?? String(e) }), tone: 'err' })
    } finally {
      fetchingRef.current = false
      setFetching(false)
    }
  }, [localVideo.id, localVideo.domestic, onDetailFetched, onPosterFetched])
  /** ffmpeg 重新截帧（1 封面 + 预览帧），所有视频（含非国产片）都可用 */
  const handleGenerateFrames = useCallback(async () => {
    if (framing) return
    setFraming(true)
    setError(null)
    try {
      const updated = await api.videoGeneratePreviews(localVideo.id)
      if (updated?.posterPath) {
        setLocalVideo((prev) => ({ ...prev, posterPath: updated.posterPath, posterSource: updated.posterSource ?? 'ffmpeg', previewPaths: updated.previewPaths }))
        setPosterVersion((v) => v + 1)
        setPreviewVersion((v) => v + 1)
        onPosterFetched?.(localVideo.id, updated.posterPath, updated.previewPaths, updated.posterSource ?? 'ffmpeg')
        toast({ text: t('detail.reframeDone'), tone: 'ok' })
      } else {
        toast({ text: t('detail.reframeFailNoFfmpeg'), tone: 'err' })
      }
    } catch (e) {
      toast({ text: t('detail.reframeFailError', { error: (e as Error)?.message ?? String(e) }), tone: 'err' })
    } finally {
      setFraming(false)
    }
  }, [localVideo.id, onPosterFetched, framing])
  /** 截帧预览帧 → {t('detail.setAsCover')}：复制为 <id>.jpg 并更新本地副本 + 通知父组件 */
  const handleSetPreviewAsCover = useCallback(
    async (previewPath: string) => {
      try {
        const updated = await api.videoSetPreviewAsCover(localVideo.id, previewPath)
        if (updated?.posterPath) {
          setLocalVideo((prev) => ({ ...prev, posterPath: updated.posterPath!, posterSource: updated.posterSource ?? 'manual' }))
          setPosterVersion((v) => v + 1)
          // 透传 previewPaths：避免父组件把已有截帧预览清空；posterSource 也透传（manual），不再硬编码 ffmpeg
          onPosterFetched?.(localVideo.id, updated.posterPath, localVideo.previewPaths, updated.posterSource ?? 'manual')
          toast({ text: t('detail.setCoverDone'), tone: 'ok' })
        } else {
          toast({ text: t('detail.setCoverFailInvalid'), tone: 'err' })
        }
      } catch (e) {
        toast({ text: t('detail.setCoverFailError', { error: (e as Error)?.message ?? String(e) }), tone: 'err' })
      }
    },
    [localVideo.id, onPosterFetched]
  )
  /** ffprobe 技术参数：本地持有，避免依赖父组件回写延迟；首次打开无则自动探测 */
  const [tech, setTech] = useState<Video['techInfo']>(video.techInfo)
  // 若无技术参数，自动用 ffprobe 读取（一次），成功则本地展示 + 回写父组件持久化
  useEffect(() => {
    if (tech) return
    let alive = true
    api
      .videoProbe(video.id)
      .then((updated) => {
        if (!alive) return
        const t = updated?.techInfo
        if (t) {
          setTech(t)
          onTechInfoFetched?.(video.id, t)
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
    // 仅在视频切换时尝试探测，tech 变化不再触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video.id])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** hover 样本图时显示原尺寸大图 */
  const [zoomUrl, setZoomUrl] = useState<string | null>(null)
  /** 备用来源标签（backupTags）默认折叠为一行；点开才展开全部 */
  const [showBackupTags, setShowBackupTags] = useState(false)
  /** ESC：放大图打开时先关放大图，否则关闭详情页（非组合键，用户要求保留） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (zoomUrl) setZoomUrl(null)
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomUrl, onClose])
  const closeTimer = useRef<number | null>(null)
  const openTimer = useRef<number | null>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  /** 当前 zoom 浮层显示的图片属于哪一组, 用于滚轮切换 */
  const zoomGroup = useRef<string[]>([])   // 当前轮播的图片 URL 组
  const zoomGroupKey = useRef<'samples' | 'preview' | null>(null)
  const zoomIndex = useRef(0)
  /** 右键关闭后短暂禁用 hover 自动打开 (防止鼠标还停在缩略图上 scheduleOpen 又开出来) */
  const hoverDisabledUntil = useRef(0)
  const disableHover = () => {
    hoverDisabledUntil.current = performance.now() + 2000
  }
  const isHoverDisabled = () => performance.now() < hoverDisabledUntil.current
  const cancelClose = () => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }
  const scheduleClose = () => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => setZoomUrl(null), 180)
  }
  /** 记录当前 hover/click 打开的图片属于哪一组, 用于滚轮切换 */
  const setZoomGroup = (group: string[], key: 'samples' | 'preview', currentUrl: string) => {
    zoomGroup.current = group
    zoomGroupKey.current = key
    zoomIndex.current = Math.max(0, group.findIndex(u => u === currentUrl))
  }
  /** 延迟打开：hover 停留 1s 稳定后才开，避免划过误触；右键关闭后 2s 内禁用 */
  const scheduleOpen = (url: string) => {
    if (isHoverDisabled()) return
    if (openTimer.current) clearTimeout(openTimer.current)
    openTimer.current = window.setTimeout(() => {
      openTimer.current = null
      if (isHoverDisabled()) return
      setZoomUrl(url)
    }, 1000)
  }
  const clearOpenTimer = () => {
    if (openTimer.current) {
      clearTimeout(openTimer.current)
      openTimer.current = null
    }
  }
  /** 卸载时清掉两个 timer */
  useEffect(() => {
    return () => {
      if (openTimer.current) clearTimeout(openTimer.current)
      if (closeTimer.current) clearTimeout(closeTimer.current)
    }
  }, [])

  // {t('detail.share')}：扫描视频文件夹 .torrent → 转磁链 → 复制第一个 → 弹 toast
  const handleShare = useCallback(async () => {
    try {
      const r = await api.videoShareTorrents(video.id)
      if (r.items.length === 0) {
        toast({ text: t('detail.torrentNotFoundInFolder', { dir: r.dir }), tone: 'info', duration: 6000 })
      } else if (r.copied) {
        toast({
          title: t('detail.magnetCopied'),
          text: `${r.items[0].name}`,
          tone: 'ok',
          action: { label: t('detail.copy'), onClick: () => void navigator.clipboard?.writeText(r.items[0].magnet) },
          duration: 6000
        })
      } else {
        toast({ text: t('detail.magnetFoundButCopyFail', { count: r.items.length }), tone: 'warn', duration: 6000 })
      }
    } catch (e) {
      toast({ text: t('detail.shareFailed', { error: (e as Error).message }), tone: 'err' })
    }
  }, [video.id])

  // 判断缓存的 javdbDetail 是否"陈旧"（含远程 URL，可能是修复前缓存的）—— 这种情况重新抓一次升级成本地路径
  // v2.2.14-fix：加上"关键截图不足 2 张"判定 — 之前番号脏时可能半拉子抓到了 cover（本地）但 samples 空/极少，
  // 旧 isStale 只看远程 URL 不看数量，误判为"新鲜"导致永远不自动重抓 → 用户每次开详情页都要手动点补齐
  const isStale = (d: Video['javdbDetail']): boolean => {
    if (!d) return true
    if (d.cover && /^https?:\/\//.test(d.cover)) return true
    const localSamples = (d.samples ?? []).filter((s) => !/^https?:\/\//.test(s))
    if (d.samples && d.samples.some((s) => /^https?:\/\//.test(s))) return true
    if (localSamples.length < 2) return true // JavDB/JavBus 正常{t('detail.back')} 6-12 张，少于 2 张视为不完整
    return false
  }

  // 打开即展示；缓存命中且不陈旧 → 零请求；否则（首次或陈旧）抓一次保存本地，之后直接命中缓存不再请求
  useEffect(() => {
    if (video.domestic) {
      // 国产片：不自动抓取元数据，封面/预览均由 ffmpeg 截帧提供
      setDetail(video.javdbDetail)
      setLoading(false)
      setError(null)
      return
    }
    if (!isStale(video.javdbDetail)) {
      setDetail(video.javdbDetail)
      setLoading(false)
      setError(null)
      return
    }
    // 自动补齐与手动「补齐信息」共享 ref 锁，避免两者同时触发造成重复请求
    if (!fetchingRef.current) {
      void forceFetch()
    }
  }, [video.id])

  const d = detail
  // 只用本地路径：远程 URL 经 posterUrl 透传会让 Chromium 直连 javdb CDN 触发 403 反盗链
  const isLocal = (u?: string) => !!u && !/^https?:\/\//.test(u)
  /** 本地可展示的 javdb 截图数量（远程 URL 无法渲染，不算有效预览图） */
  const localSamples = d?.samples?.filter(isLocal).length ?? 0
  // 手动{t('detail.setAsCover')}（posterSource='manual'，预览帧{t('detail.setAsCover')}）优先级最高，立即生效且持久；
  // 否则用详情真实封面（d.cover），再退回 posterPath
  const originalCover =
    (localVideo.posterSource === 'manual' && localVideo.posterPath
      ? localVideo.posterPath
      : d?.cover && isLocal(d.cover)
        ? d.cover
        : localVideo.posterPath) || null

  // 进入「无预览图」的详情页时自动截帧：与手动「重新截帧」完全一致（1 封面 + 预览帧，走同一 IPC）。
  // 元数据自动补齐进行中先等待（补齐可能带回 javdb 截图）；补齐结束仍无任何预览图（samples 与
  // ffmpeg 预览帧均为空）时自动执行一次，成功后预览帧持久化，下次打开直接命中不再重复。
  useEffect(() => {
    if (autoFramedRef.current) return
    if (fetchingRef.current || framing) return
    if ((localVideo.previewPaths?.length ?? 0) > 0) return
    if (localSamples > 0) return
    autoFramedRef.current = true
    void handleGenerateFrames()
  }, [video.id, localVideo.previewPaths, localSamples, fetching, framing, handleGenerateFrames])

  // 自动截帧计划中：本地截图与预览帧均为空且元数据补齐已结束。此期间屏蔽单帧兜底，
  // 避免单帧兜底与完整截帧两个 ffmpeg 进程同时截同一文件
  const autoFramePlanned =
    !autoFramedRef.current &&
    (localVideo.previewPaths?.length ?? 0) === 0 &&
    localSamples === 0 &&
    !fetching &&
    !framing
  // 无封面/封面加载失败 → ffmpeg 截帧兜底（懒加载；自动截帧规划中/进行中时暂不触发单帧兜底）
  const { fallbackPoster, isFrameFallback } = useFrameFallback(
    localVideo,
    originalCover && !coverImgError
      ? originalCover
      : autoFramePlanned || (autoFramedRef.current && framing)
        ? '__auto_frame_planned__'
        : null
  )
  const coverSrc = (originalCover && !coverImgError ? originalCover : null) ?? fallbackPoster

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm overflow-auto thin-scroll animate-modal-backdrop"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-5xl max-h-[92vh] overflow-auto thin-scroll bg-ink-850 rounded-2xl ring-1 ring-white/10 shadow-2xl shadow-black/50 animate-modal-panel"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-5" onClick={(e) => e.stopPropagation()}>
        {/* 顶部工具条 */}
        <div className="flex items-center justify-between mb-4 sticky top-0 -mx-5 px-5 py-3 bg-ink-850/95 z-10 backdrop-blur-sm border-b border-white/5">
          <button
            className="no-drag h-8 px-3 rounded-lg flex items-center gap-1.5 bg-ink-700 hover:bg-ink-600 text-white text-sm transition-colors"
            onClick={onClose}
          >
            <Icon name="arrowLeft" size={14} />
            {t('detail.back')}
          </button>
          <div className="flex items-center gap-2">
            <button
              className="no-drag h-8 px-3 rounded-lg flex items-center gap-1.5 bg-ink-700 hover:bg-ink-600 text-white text-sm transition-colors"
              onClick={handleShare}
              title={t('detail.scanTorrentTitle')}
            >
              <Icon name="copy" size={13} />
              {t('detail.share')}
            </button>
            {!video.domestic ? (
              <button
                className="no-drag h-8 px-3 rounded-lg flex items-center gap-1.5 bg-ink-700 hover:bg-ink-600 text-white text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                onClick={forceFetch}
                disabled={fetching || framing}
                title={t('detail.refetchInfoTitle')}
              >
                <Icon name="refresh" size={13} className={fetching ? 'animate-spin' : ''} />
                {fetching ? t('detail.processing') : t('detail.refetchInfo')}
              </button>
            ) : null}
            <button
              className="no-drag h-8 px-3 rounded-lg flex items-center gap-1.5 bg-ink-700 hover:bg-ink-600 text-white text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleGenerateFrames}
              disabled={fetching || framing}
              title={t('detail.reframeTitle')}
            >
              <Icon name="film" size={13} className={framing ? 'animate-spin' : ''} />
              {framing ? t('detail.framing') : t('detail.reframe')}
            </button>
            {onToggleFlag ? (
              <>
                <button
                  className={`no-drag h-8 w-9 rounded-lg flex items-center justify-center transition-colors ${
                    video.favorite ? 'bg-brand text-white' : 'bg-ink-700 hover:bg-ink-600 text-white'
                  }`}
                  onClick={() => onToggleFlag(video.id, 'favorite')}
                  title={video.favorite ? t('detail.unfavorite') : t('detail.favorite')}
                >
                  <Icon name="heart" size={14} className={video.favorite ? 'fill-current' : ''} />
                </button>
              </>
            ) : null}
          </div>
        </div>

        {/* 封面 + 元数据 —— 左栏封面(固定2:3)+简介, 右栏标题/按钮/Meta/标签/{t('detail.fileInfo')}
            封面保持 aspect-[2/3] 海报比例, 不被右栏 self-stretch 撑得过高导致大片模糊背景;
            简介放到封面下方, 让左栏也有足够高度, 两栏视觉均衡. */}
        <div className="grid grid-cols-[260px_1fr] gap-6 mb-6 items-start">
          {/* 左栏：封面(固定 2:3) + 简介(紧跟下方) */}
          <div className="flex flex-col gap-4">
            <div className="aspect-[2/3] w-full rounded-xl overflow-hidden bg-ink-800 ring-1 ring-white/10 relative shrink-0">
            {coverSrc ? (
              <div className="absolute inset-0">
                {/* 模糊铺底：横竖屏封面完整显示，四周裁切处由模糊同图填充 */}
                <img
                  src={posterUrl(coverSrc, posterVersion) ?? ''}
                  alt=""
                  aria-hidden
                  className="absolute inset-0 h-full w-full scale-110 object-cover blur-xl opacity-40"
                />
                <img
                  src={posterUrl(coverSrc, posterVersion) ?? ''}
                  alt={video.title}
                  className="relative h-full w-full object-contain poster-img"
                  onError={() => setCoverImgError(true)}
                />
              </div>
            ) : (
              <div
                className="h-full w-full flex items-center justify-center text-5xl font-bold text-white/80"
                style={{ background: placeholderGradient(video.title) }}
              >
                {titleInitial(video.title)}
              </div>
            )}
          </div>{/* 封面容器结束 */}
            {/* 简介 —— 纯文本段落接封面下方, 用细分隔线和封面区分, 无卡片感 */}
            {video.description ? (
              <div className="text-[13px] text-white/70 leading-[1.8] whitespace-pre-wrap max-h-[280px] overflow-y-auto pt-4 border-t border-white/10">
                {video.description}
              </div>
            ) : null}
          </div>{/* 左栏 flex-col 结束 */}
          <div className="min-w-0 flex flex-col">
            {d ? (
              <span
                className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium mb-2 ${
                  d.source === 'javbus'
                    ? 'bg-amber-500/15 text-amber-400 ring-1 ring-amber-500/30'
                    : d.source === 'javinfo'
                      ? 'bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30'
                      : d.source === 'javapi'
                        ? 'bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/30'
                        : 'bg-brand/15 text-brand ring-1 ring-brand/30'
                }`}
              >
                {t('detail.dataSource', { source: d.source === 'javbus' ? 'JavBus' : d.source === 'javinfo' ? 'Javinfo' : d.source === 'javapi' ? 'Javapi' : 'JavDB' })}
              </span>
            ) : null}
            {/* 截帧封面标识：无真实封面，展示的是视频画面里截的一帧（d.cover 有真实封面时不显示） */}
            {isFrameFallback && !(d?.cover && isLocal(d.cover)) ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium mb-2 bg-fuchsia-500/15 text-fuchsia-400 ring-1 ring-fuchsia-500/30">
                <Icon name="film" size={11} className="fill-current" />
                {t('detail.isFfmpegCoverLabel')}
              </span>
            ) : null}
            {/* 国产片徽章：纯中文文件夹，不抓元数据，仅 ffmpeg 截帧 */}
            {video.domestic ? (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium mb-2 bg-green-500/15 text-green-400 ring-1 ring-green-500/30">
                {t('detail.domesticLabel')}
              </span>
            ) : null}
            {/* 系列徽章：同 base code 多分集共享元数据 */}
            {seriesBase && seriesMembers && seriesMembers.length > 1 ? (
              <div className="mb-3">
                <div className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-amber-500/15 text-amber-400 ring-1 ring-amber-500/30 mb-2">
        {t('detail.belongsToSeries', { series: seriesBase, count: seriesMembers.length })}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {seriesMembers.map((m, idx) => {
                    const isCur = m.video?.id === video.id
                    // 按钮文字：从文件名（去扩展名）剥出 base code，只保留分集后缀，
                    // 例如 sone-560_1.mp4 → "_1"，hunta-468-cd2.mp4 → "-cd2"。
                    // 因为 video.title 在 reconcile 时被写成了 Excel 里的 base code（如 SONE-560），
                    // 所有分集 title 都一样，无法区分，所以必须用原始文件名。
                    const rawFile = m.video?.fileName ?? ''
                    const nameNoExt = rawFile.replace(/\.[^.]+$/, '')
                    const base = extractBaseCode(nameNoExt) || m.code
                    let label = nameNoExt
                    if (base) {
                      const stripped = nameNoExt.replace(new RegExp('^' + base.replace(/[-]/g, '[-_]') + '\\s*', 'i'), '').trim()
                      label = stripped || nameNoExt
                    }
                    return (
                      <button
                        key={m.video?.id ?? `${m.code}-${idx}`}
                        className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors ${
                          isCur
                            ? 'bg-brand text-white'
                            : 'bg-ink-700 hover:bg-ink-600 text-white/80'
                        }`}
                        onClick={() => {
                          if (!isCur && m.video) onOpenRelated?.(m)
                        }}
                        title={rawFile}
                      >
                        {label}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}
            <div className="flex items-center gap-2.5 mb-1 flex-wrap">
              <div className="text-2xl font-semibold text-white break-all">
                {extractBaseCode(video.title || '') || video.title}
              </div>
              {seriesBase && seriesMembers && seriesMembers.length > 1 ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium bg-brand text-white shrink-0">
                  {t('detail.currentEpisodeLabel', {
                    label:
                      (() => {
                        const rawFile = video.fileName ?? ''
                        const nameNoExt = rawFile.replace(/\.[^.]+$/, '')
                        const base = extractBaseCode(nameNoExt) || seriesBase
                        const stripped = nameNoExt
                          .replace(new RegExp('^' + base.replace(/[-]/g, '[-_]') + '\\s*', 'i'), '')
                          .trim()
                        return stripped || t('detail.episodeUnknown')
                      })()
                  })}
                </span>
              ) : null}
            </div>
            {d?.title && d.title !== video.title ? (
              <div className="text-white/50 text-sm mb-2 break-all">{d.title}</div>
            ) : (
              <div className="mb-2" />
            )}

            {/* 我的推荐评分（md 权威，替换 javdb 评分） */}
            {video.rating != null ? (
              <div className="flex items-center gap-2.5 mb-3">
                <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-brand/15 ring-1 ring-brand/30">
                  <Icon name="star" size={16} className="text-brand fill-brand" />
                  <span className="text-brand font-bold text-xl leading-none tabular-nums">
                    {video.rating.toFixed(2)}
                  </span>
                </span>
                <span className="text-white/40 text-xs">{t('detail.myRecommendedScore')}</span>
              </div>
            ) : null}

            {/* 主 CTA 行：参考大厂设计，{t('detail.play')}按钮放在内容区（更突出、离标题/元信息更近），
                顶栏只保留次要操作（{t('detail.share')}/补齐/收藏）。同时把"{t('detail.edit')}/{t('detail.openLocation')}/{t('detail.deleteFile')}"等
                也放这里作为二级按钮组，避免再{t('detail.back')}顶栏。 */}
            <div className="flex flex-wrap items-center gap-2 mb-4">
              <button
                className="h-11 px-7 rounded-xl flex items-center gap-2.5 bg-brand hover:brightness-110 text-white text-sm font-semibold shadow-lg shadow-brand/40 transition-all"
                onClick={() => onPlay(video)}
              >
                <Icon name="play" size={16} className="fill-current" />
                {t('detail.play')}
              </button>
              {onEdit ? (
                <button
                  className="h-11 px-4 rounded-xl flex items-center gap-2 bg-ink-700 hover:bg-ink-600 text-white/90 hover:text-white text-sm transition-colors"
                  onClick={() => onEdit(video)}
                  title={t('detail.editTitle')}
                >
                  <Icon name="pencil" size={14} />
                  {t('detail.edit')}
                </button>
              ) : null}
              <button
                className="h-11 px-4 rounded-xl flex items-center gap-2 bg-ink-700 hover:bg-ink-600 text-white/90 hover:text-white text-sm transition-colors"
                onClick={() => void api.shellRevealInFolder(video.path)}
                title={t('detail.openLocationTitle')}
              >
                <Icon name="folderOpen" size={14} />
                {t('detail.openLocation')}
              </button>
              {onDelete ? (
                <button
                  className="h-11 px-4 rounded-xl flex items-center gap-2 bg-red-500/10 hover:bg-red-500/25 text-red-300 hover:text-red-200 text-sm transition-colors"
                  onClick={() => onDelete(video)}
                  title={t('detail.deleteFileTitle')}
                >
                  <Icon name="trash" size={14} />
                  {t('detail.deleteFile')}
                </button>
              ) : null}
            </div>

            <div className="space-y-1.5 mb-4">
              <MetaRow label={t('detail.code')} value={d?.code || extractBaseCode(video.title || '') || video.title} />
              <MetaRow label={t('detail.date')} value={d?.date} />
              <MetaRow label={t('detail.duration')} value={d?.duration} />
              <MetaRow label={t('detail.fileSize')} value={video.fileSize ? formatSize(video.fileSize) : undefined} />
              <MetaRow label={t('detail.techInfo')} value={formatTech(tech)} />
              <MetaRow label={t('detail.director')} value={d?.director} />
              <MetaRow label={t('detail.studio')}>
                {d?.studio ? (
                  <button
                    type="button"
                    onClick={() => onPickFilter?.({ type: 'studio', value: d.studio! })}
                    className="text-brand hover:underline underline-offset-2"
                  >
                    {d.studio}
                  </button>
                ) : undefined}
              </MetaRow>
              <MetaRow label={t('detail.series')}>
                {d?.series ? (
                  <button
                    type="button"
                    onClick={() => onPickFilter?.({ type: 'series', value: d.series! })}
                    className="text-brand hover:underline underline-offset-2"
                  >
                    {d.series}
                  </button>
                ) : undefined}
              </MetaRow>
              {/* Excel 片单「分类」列的单值（如"剧情"、"单体"），独立于 tagCategories */}
              {localVideo.introCategory ? (
                <MetaRow label={t('detail.category')}>
                  <button
                    type="button"
                    onClick={() => onPickFilter?.({ type: 'category', value: localVideo.introCategory! })}
                    className="text-brand hover:underline underline-offset-2"
                  >
                    {localVideo.introCategory}
                  </button>
                </MetaRow>
              ) : null}
              {/* javdb 评分仅在没有我的评分时兜底显示 */}
              <MetaRow label={t('detail.score')} value={video.rating != null ? undefined : d?.rating} />
              {/* 
                朋友 v2.3.2 在此处加了一行 <MetaRow label="类别"> 直接展示 d.genres。
                v2.2.13 文档标签分层改造后：
                - 文档标签（tagCategories 结构化 / tags 平铺）在下方统一「标签」MetaRow 里按 brand 色系分组展示；
                - 数据源 genres 在 store.ts schemaVersion 迁移时已剥离进 backupTags，
                  由下方「标签」MetaRow 的「数据源」分类（sky 色系 + 默认折叠 3 个）统一承载；
                - 朋友这行完全冗余，删除避免两处重复展示 genres + MetaRow label 冲突告警。
              */}
              {(() => {
                const female = d?.actresses?.length ? d.actresses : d?.actors ?? []
                return female.length > 0 ? (
                  <MetaRow label={t('detail.actress')}>
                    <div className="flex flex-wrap gap-1.5 min-w-0">
                      {female.map((a) => (
                        <button
                          key={a}
                          type="button"
                          onClick={() => onPickFilter?.({ type: 'actor', value: a })}
                          className="px-2 py-0.5 rounded-md bg-white/6 ring-1 ring-white/5 text-white/75 text-xs hover:bg-brand/20 hover:text-brand hover:ring-brand/30 transition-colors"
                        >
                          {a}
                        </button>
                      ))}
                    </div>
                  </MetaRow>
                ) : null
              })()}
            </div>

            {/* v2.2.13 文档标签分层：
                有结构化 tagCategories → 按分类分组展示主标签；
                无结构化但有文档平铺 tags → 退化一组展示；
                无文档标签 + 有 backupTags → 直接把数据源 tags 作主标签展示（不在「备用」里折叠）。
                按钮样式：文档主标签用 brand 色系；备用t('detail.sourceTag')（展开后）用 info 色系区分来源。 */}
            {(() => {
              const cats = localVideo.tagCategories
              const primary = primaryTags({ tags: localVideo.tags, tagCategories: cats })
              const backup = localVideo.backupTags ?? []
              const hasDoc = hasDocTags({ tags: localVideo.tags, tagCategories: cats })
              // 主标签节点：按分类分组 / 平铺（结构化 vs 退化）
              const primaryNode = (() => {
                if (cats && Object.keys(cats).length > 0) {
                  // v2.2.14-fix：分类名 normalize（去空格 + 去末尾冒号斜杠），
                  // 防 tagCategories 里同时存在 "分类" / "分类:" / "分类/" 等
                  // 只差标点的 key 导致 React key 重复 Warning
                  const normalizeCat = (n: string) =>
                    n.trim().replace(/[:：/\\]+$/, '').trim()
                  // 去重 + 过滤空 tag 字符串 + 过滤非标签分类 + key 加索引后缀
                  const seen = new Set<string>()
                  const dedup: [string, string[]][] = []
                  for (const [name, rawList] of Object.entries(cats)) {
                    const norm = normalizeCat(name)
                    if (!norm) continue
                    if (NON_TAG_CATEGORY_NAMES.has(norm)) continue
                    const list = Array.from(new Set((rawList ?? []).map(t => t?.trim() ?? '').filter(Boolean)))
                    if (!list.length) continue
                    if (seen.has(norm)) continue
                    seen.add(norm)
                    dedup.push([norm, list])
                  }
                  if (!dedup.length) return null
                  return (
                    <div className="space-y-1.5 min-w-0">
                      {dedup.map(([catName, list], idx) => (
                        <div key={`${catName}_${idx}`} className="flex flex-wrap gap-1.5 min-w-0 items-center">
                          <span className="text-[11px] text-white/40 shrink-0 pr-1 min-w-[3.5rem]">{catName}</span>
                          <div className="flex flex-wrap gap-1.5 min-w-0">
                            {list.map((tagStr) => (
                              <button
                                key={`${catName}:${tagStr}`}
                                type="button"
                                onClick={() => onPickTag?.(tagStr)}
                                title={t('detail.filterTagsByCategory', { category: catName, tag: tagStr })}
                                className="px-2 py-0.5 rounded-md bg-brand/12 ring-1 ring-brand/20 text-brand text-xs hover:bg-brand/25 hover:ring-brand/40 transition-colors"
                              >
                                {tagStr}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                }
                if (primary.length > 0) {
                  return (
                    <div className="flex flex-wrap gap-1.5 min-w-0">
                      {primary.map((tagStr) => (
                        <button
                          key={tagStr}
                          type="button"
                          onClick={() => onPickTag?.(tagStr)}
                          title={t('detail.filterAllDocs', { tag: tagStr })}
                          className="px-2 py-0.5 rounded-md bg-brand/12 ring-1 ring-brand/20 text-brand text-xs hover:bg-brand/25 hover:ring-brand/40 transition-colors"
                        >
                          {tagStr}
                        </button>
                      ))}
                    </div>
                  )
                }
                return null
              })()

              // 备用t('detail.sourceTag')节点：
              //  - 有文档标签（即上面展示了主标签）→ 折叠为一行，点开才展开（用户要求的折叠备用展示）
              //  - 无文档标签 → 不作为「备用」折叠，而作主标签直接展示（info 色系标识来源）
              const backupNode = (() => {
                if (!backup.length) return null
                if (!hasDoc) {
                  // 无文档：backupTags 就是主标签
                  return (
                    <div className="flex flex-wrap gap-1.5 min-w-0">
                      {backup.map((tagStr) => (
                        <button
                          key={`b:${tagStr}`}
                          type="button"
                          onClick={() => onPickTag?.(tagStr)}
                          title={t('detail.filterAllSourcePrimary', { tag: tagStr })}
                          className="px-2 py-0.5 rounded-md bg-sky-500/12 ring-1 ring-sky-400/20 text-sky-300 text-xs hover:bg-sky-500/25 hover:ring-sky-400/40 transition-colors"
                        >
                          {tagStr}
                        </button>
                      ))}
                    </div>
                  )
                }
                // 有文档：折叠为一行（默认展示前 3 个 + 展开按钮）
                const shown = showBackupTags ? backup : backup.slice(0, 3)
                return (
                  <div className="mt-0.5 min-w-0">
                    <div className="flex flex-wrap gap-1.5 items-center min-w-0">
                      <span className="text-[11px] text-white/35 shrink-0 pr-1 min-w-[3.5rem]">{t('detail.sourceTag')}</span>
                      <div className="flex flex-wrap gap-1.5 min-w-0">
                        {shown.map((tagStr) => (
                          <button
                            key={`b:${tagStr}`}
                            type="button"
                            onClick={() => onPickTag?.(tagStr)}
                            title={t('detail.filterAllSourceBackup', { tag: tagStr })}
                            className="px-2 py-0.5 rounded-md bg-sky-500/10 ring-1 ring-sky-400/15 text-sky-300/80 text-[11px] hover:bg-sky-500/20 hover:ring-sky-400/35 transition-colors"
                          >
                            {tagStr}
                          </button>
                        ))}
                      </div>
                      {backup.length > 3 && !showBackupTags ? (
                        <button
                          type="button"
                          onClick={() => setShowBackupTags(true)}
                          className="text-[11px] text-white/45 hover:text-white/70 px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors"
                        >
                          {t('detail.andMoreCount', { count: backup.length - 3 })}
                        </button>
                      ) : showBackupTags ? (
                        <button
                          type="button"
                          onClick={() => setShowBackupTags(false)}
                          className="text-[11px] text-white/45 hover:text-white/70 px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors"
                        >
                          {t('detail.collapse')}
                        </button>
                      ) : null}
                    </div>
                    <div className="text-[10px] text-white/30 mt-1">
                      文档片单标签（彩色）是权威分类；数据源抓取的 genres（蓝色）仅作备用参考。
                    </div>
                  </div>
                )
              })()

              if (!primaryNode && !backupNode) return null
              return (
                <MetaRow label={t('detail.tag')}>
                  <div className="space-y-1.5 min-w-0">
                    {primaryNode}
                    {backupNode}
                  </div>
                </MetaRow>
              )
            })()}

            {loading ? (
              <div className="mt-4 text-white/40 text-xs">{t('detail.fetchingJavdbDetail')}</div>
            ) : null}
            {error ? <div className="mt-4 text-amber-400 text-xs">{error}</div> : null}

            {/* {t('detail.fileInfo')} */}
            <div className="pt-3 border-t border-white/5 space-y-1">
              <div className="text-white/40 text-[11px] mb-1.5 flex items-center gap-1.5">
                <Icon name="info" size={11} className="text-white/30" />
                {t('detail.fileInfo')}
              </div>
              <MetaRow label={t('detail.fileName')} value={video.fileName} />
              {video.addedAt ? (
                <MetaRow label={t('detail.addedAt')} value={new Date(video.addedAt).toLocaleString('zh-CN')} />
              ) : null}
              {video.lastPlayedAt ? (
                <MetaRow label={t('detail.lastPlayedAt')} value={new Date(video.lastPlayedAt).toLocaleString('zh-CN')} />
              ) : null}
              {video.durationSec ? (
                <MetaRow label={t('detail.duration')} value={`${Math.floor(video.durationSec / 60)} 分 ${Math.round(video.durationSec % 60)} 秒`} />
              ) : null}
              {video.path ? <MetaRow label={t('detail.fullPath')} value={video.path} /> : null}
            </div>
          </div>
        </div>

        {/* 关键截图（来自 javdb）—— 过滤掉陈旧远程 URL（已重抓但还没写回的） */}
        {(() => {
          const all = d?.samples ?? []
          const remoteOnly = all.filter(u => !isLocal(u))
          const localGroup = all.filter(isLocal)
          const localZoomGroup = localGroup.map(u => posterUrl(u) ?? u)
          const total = d?.samplesTotal ?? 0
          const got = all.length
          const failedCount = total > got ? total - got : 0
          const rawReasons = [...new Set(d?.sampleErrors ?? [])].filter(Boolean)
          const reasonLines = rawReasons.map(renderFailReason)
          const hasFailed = failedCount > 0
          const showFailInline = hasFailed && d
          if (all.length === 0) {
            // v2.2.14：详情抓到了但截图一张都没有 → 显示原因说明，不再让整个区块神秘消失
            if (d) {
              return (
                <div className="mb-6">
                  <div className="text-white/80 font-medium mb-2 flex items-center gap-2">
                    <Icon name="info" size={13} className="text-[#FF6B8A] animate-pulse shrink-0" />
                    {t('detail.keyScreenshotsHeader', { count: failedCount || t('app.none') })}
                    <span className="text-white/45 text-[12px]">{hasFailed ? t('detail.downloadFailed') : t('detail.notFetched')}</span>
                  </div>
                  <div className="rounded-lg border border-white/5 bg-ink-800/50 px-3 py-2.5 text-[12px] text-amber-400/80 leading-relaxed space-y-1">
                    {hasFailed ? (
                      <>
                        <div>{t('detail.keyScreenshotFailedCount', { count: failedCount })}</div>
                        {reasonLines.length > 0 ? (
                          <ul className="list-disc list-inside text-amber-400/90 space-y-0.5 pl-1">
                            {reasonLines.map((r, i) => <li key={i}>{r}</li>)}
                          </ul>
                        ) : (
                          <div className="text-amber-400/70">{t('detail.screenshotFailReasonDefault')}</div>
                        )}
                        <div className="text-white/55 pt-1">{t('detail.keyScreenshotRetryHint')}</div>
                      </>
                    ) : t('detail.keyScreenshotNone')}
                  </div>
                </div>
              )
            }
            return null
          }
          return (
            <div>
              <div className="text-white/80 font-medium mb-2 flex items-center gap-2 flex-wrap">
                {t('detail.keyScreenshotsHeader', { count: all.length })}
                {remoteOnly.length > 0 ? <span className="text-white/40 text-xs">· {t('detail.remoteUrlCount', { count: remoteOnly.length })}</span> : null}
                {localGroup.length > 1 ? (
                  <span className="flex items-center gap-1.5 text-white/45 text-[12px] ml-2">
                    <Icon name="info" size={14} className="text-[#FF6B8A] animate-pulse shrink-0" />
                    <span>{t('detail.hoverHint')}</span>
                  </span>
                ) : null}
              </div>
              {/* 部分截图下载失败（还有能显示的图）—— 顶部显示失败详情 */}
              {showFailInline && (
                <div className="mb-3 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-[12px] text-amber-300/90 leading-relaxed">
                  <div className="font-medium mb-1">
                    {t('detail.keyScreenshotPartialFail', { got, total, fail: failedCount })}
                  </div>
                  {reasonLines.length > 0 ? (
                    <ul className="list-disc list-inside space-y-0.5 text-amber-200/90">
                      {reasonLines.map((r, i) => <li key={i}>{r}</li>)}
                    </ul>
                  ) : (
                    <div className="text-amber-300/80">{t('detail.screenshotFailReasonDefault')}</div>
                  )}
                </div>
              )}
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                {all.map((url, i) => (
                  <div
                    key={`${url}_${i}`}
                    className={`aspect-video rounded-lg overflow-hidden bg-ink-800 ${isLocal(url) ? 'cursor-zoom-in' : 'opacity-30'}`}
                    onMouseEnter={isLocal(url) ? () => {
                      const zu = posterUrl(url) ?? url
                      setZoomGroup(localZoomGroup, 'samples', zu)
                      cancelClose(); scheduleOpen(zu)
                    } : undefined}
                    onMouseLeave={isLocal(url) ? clearOpenTimer : undefined}
                  >
                    {isLocal(url) ? (
                      <img
                        src={posterUrl(url) ?? ''}
                        alt={`sample-${i}`}
                        loading="lazy"
                        decoding="async"
                        className="h-full w-full object-cover poster-img transition-transform duration-300 hover:scale-105"
                      />
                    ) : (
                      <div className="h-full w-full flex items-center justify-center text-white/30 text-[11px]">
                        t('detail.remoteUrlWarning')
                      </div>
                    )}
                  </div>
                ))}
               </div>
            </div>
          )
        })()}

        {/* ffmpeg 截帧预览帧（封面外的多张预览，本地 previewPaths）；国产片也走这里 */}
        {previewPaths.length > 0 ? (
          <div className="mb-6">
            <div className="text-white/80 font-medium mb-2 flex items-center gap-1.5 flex-wrap">
              <Icon name="film" size={13} className="text-white/40" />
              {t('detail.previewFramesHeader', { count: previewPaths.length })}
              {previewPaths.length > 1 ? (
                <span className="flex items-center gap-1.5 text-white/45 text-[12px] ml-2">
                  <Icon name="info" size={14} className="text-[#FF6B8A] animate-pulse shrink-0" />
                  <span>{t('detail.hoverHint')}</span>
                </span>
              ) : null}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
              {previewUrls.map((displayUrl, i) => (
                <div
                  key={displayUrl}
                  className="aspect-video rounded-lg overflow-hidden bg-ink-800 cursor-zoom-in relative group/preview"
                  title={t('detail.hoverHint2')}
                  onMouseEnter={() => {
                    setZoomGroup(previewUrls, 'preview', displayUrl)
                    cancelClose(); scheduleOpen(displayUrl)
                  }}
                  onMouseLeave={clearOpenTimer}
                  onClick={() => {
                    setZoomGroup(previewUrls, 'preview', displayUrl)
                    setZoomUrl(displayUrl)
                  }}
                >
                  <img
                    src={displayUrl}
                    alt={`preview-${i}`}
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover poster-img"
                  />
                  {/* {t('detail.setAsCover')}：hover 显示，点击把这帧复制为封面 */}
                  <button
                    type="button"
                    className="absolute bottom-1.5 right-1.5 opacity-0 group-hover/preview:opacity-100 transition-opacity px-2 py-1 rounded-md bg-white/95 text-slate-900 hover:bg-brand hover:text-white text-[11px] font-medium flex items-center gap-1 no-drag shadow-md shadow-black/25"
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleSetPreviewAsCover(previewPaths[i])
                    }}
                    title={t('detail.setAsCoverTitle')}
                  >
                    <Icon name="film" size={10} className="fill-current" />
                    {t('detail.setAsCover')}
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {/* {t('detail.relatedRecommendHeading')} */}
        {related && related.length > 0 ? (
          <div className="mb-6">
            <div className="text-white/80 font-medium mb-2 flex items-center gap-1.5">
              <Icon name="sparkles" size={13} className="text-brand" />
              {t('detail.relatedRecommendHeading')}
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3">
              {related.map((r) => {
                const rs = resolveEntryPoster(r.video) ? posterUrl(resolveEntryPoster(r.video)!) : null
                return (
                  <button
                    key={r.code}
                    className="group rounded-lg overflow-hidden bg-ink-800 ring-1 ring-white/5 aspect-[2/3] relative hover:ring-brand/50 transition-colors"
                    onClick={() => onOpenRelated?.(r)}
                    title={r.title}
                  >
                    {rs ? (
                      <img src={rs} alt={r.title} className="h-full w-full object-cover poster-img group-hover:scale-105 transition-transform duration-300" loading="lazy" />
                    ) : (
                      <div
                        className="h-full w-full flex items-center justify-center text-2xl font-bold text-white/70"
                        style={{ background: placeholderGradient(r.code) }}
                      >
                        {titleInitial(r.code)}
                      </div>
                    )}
                    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-1.5 pb-1 pt-5">
                      <div className="flex items-end justify-between gap-1">
                        <div className="text-[11px] text-white truncate min-w-0 flex-1">{r.code}</div>
                        {r.video?.durationSec ?? r.video?.techInfo?.durationSec ? (
                          <div className="text-[10px] text-white/70 tabular-nums shrink-0">{formatDuration((r.video?.durationSec ?? r.video?.techInfo?.durationSec)!)}</div>
                        ) : null}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

      </div>
      </div>

      {/* hover 样本图时显示原尺寸大图（lightbox） */}
      {zoomUrl ? (
        <div
          ref={overlayRef}
          data-zoom-overlay
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/85 backdrop-blur-sm p-6 cursor-zoom-out select-none"
          onMouseMove={(e) => {
            // 实时检测光标是否在图片内：不在（图片外灰色区域）就 scheduleClose
            // 在图片内就 cancelClose（保持大图）
            const img = overlayRef.current?.querySelector('img')
            if (!img) return
            const r = img.getBoundingClientRect()
            const outside =
              e.clientX < r.left ||
              e.clientX > r.right ||
              e.clientY < r.top ||
              e.clientY > r.bottom
            if (outside) scheduleClose()
            else cancelClose()
          }}
          onMouseLeave={scheduleClose}
          onClick={(e) => {
            e.stopPropagation()
            disableHover()            // 左键关闭也短暂禁用, 防止马上又开
            setZoomUrl(null)
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            disableHover()            // 右键关闭后 2s 内禁用 hover 自动打开
            setZoomUrl(null)
          }}
          onWheel={(e) => {
            e.preventDefault()
            const grp = zoomGroup.current
            if (!grp.length) return
            let next = zoomIndex.current + (e.deltaY > 0 ? 1 : -1)
            if (next < 0) next = grp.length - 1
            if (next >= grp.length) next = 0
            zoomIndex.current = next
            cancelClose()
            setZoomUrl(grp[next])
          }}
        >
          <img
            src={zoomUrl}
            alt="sample-zoom"
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              disableHover()
              setZoomUrl(null)
            }}
            className="max-w-[94vw] max-h-[94vh] object-contain rounded-lg shadow-2xl"
          />
          {/* 右下角小提示: 当前位置 + 滚轮/右键 */}
          {zoomGroup.current.length > 1 ? (
            <div className="absolute bottom-3 right-4 text-[11px] text-white/50 bg-black/50 rounded-md px-2 py-1 pointer-events-none">
              {zoomIndex.current + 1} / {zoomGroup.current.length} · {t('detail.wheelToggleClose')}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
