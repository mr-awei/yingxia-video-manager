import { useState } from 'react'
import type { ReconcileResult, RenamePreviewItem } from '../../../shared/types'
import { extractCode } from '../../../shared/code'
import { t, getLocale } from '../../../shared/i18n'
import Icon from './Icon'

const GROK_URL = 'https://grok.com'

// ============ AI 提示词常量（成人番号片单，保持原样） ============
const PROMPT_TEXT_ZH = `请根据我提供的番号，按照以下要求生成影匣片单 Excel 内容：

1. 先查询该番号的准确信息（片商、剧情、时长、类型等）。
2. 先确定「分类」（从下方分类体系选一个主分类）。
3. 用中文撰写详细简介，风格参考下方「简介模版」。
4. 简介要包含：核心设定、关键过程、高潮/特色内容，语言流畅有画面感。
5. 简介结束后，参考下方「完整分类标签系统」进行打标签，按 9 个标签类别分栏填写（主题 / 角色 / 服装 / 体型 / 行为 / 玩法 / 场景 / 剧情 / 其他），每栏内多标签用顿号分隔。
6. 最后给出推荐评分（满分10分，保留两位小数），并简要说明评分依据。
7. 如果我一次提供多个番号，请逐一处理，保持格式统一。

【Excel 表头】编号\t品番\t分类\t推荐评分\t简介\t主题\t角色\t服装\t体型\t行为\t玩法\t场景\t剧情\t其他

【分类体系】从下方选一个最匹配的主分类填入「分类」列：
- 剧情 / 单体 / 恋爱 / 美少女 / 制服 / 角色扮演 / 校园 / 职场 / 家庭 / 特殊 / 其他

【评分标准】10 分制：
- 9.5-10.0 殿堂级必看，综合体验极佳
- 9.0-9.5 强烈推荐，各方面表现优秀
- 8.0-9.0 推荐观看，有明显亮点
- 7.0-8.0 中规中矩，可看
- 6.0-7.0 及格以上，有不足但不影响观看
- 5.0-6.0 勉强可看，亮点稀少
- 5.0 以下 可跳过 / 避雷

【简介模版参考】请保持 80-150 字，突出核心设定、关键看点、类型标签。避免剧透关键转折。`

const PROMPT_TEXT_EN = `Generate a YingXia sheet Excel for the given codes. Follow these rules:

1. Look up accurate metadata for each code (studio, plot, duration, genre, etc.).
2. Pick one main category from the category system below and write it to the "Category" column.
3. Write the synopsis in English, using the template style below.
4. Synopsis should cover: core premise, key moments, highlights. Keep it vivid and engaging.
5. After the synopsis, assign tags into each of the 9 tag-category columns (Theme / Role / Costume / BodyType / Behavior / Play / Scene / Plot / Other). Separate multiple tags inside one cell with commas.
6. End with a recommended rating (10-point scale, 2 decimals) and a brief rationale.
7. Process each code separately if multiple codes are provided. Keep format consistent across all rows.

【Excel columns】ID\tCode\tCategory\tRating\tSynopsis\tTheme\tRole\tCostume\tBodyType\tBehavior\tPlay\tScene\tPlot\tOther

【Category system】Pick the single best-fit category:
- Story / Solo / Romance / BeautifulGirl / Uniform / Cosplay / School / Workplace / Family / Special / Other

【Rating scale】10 points:
- 9.5-10.0 Masterpiece, essential viewing
- 9.0-9.5 Strongly recommended, excellent overall
- 8.0-9.0 Recommended, notable highlights
- 7.0-8.0 Decent, watchable
- 6.0-7.0 Above average, some flaws
- 5.0-6.0 Barely watchable, few highlights
- Below 5.0 Skip / caution

【Synopsis template hint】Keep 80-150 words. Highlight core premise, key selling points, and genre tags. Avoid spoiling major twists.`

function getPromptText(): string {
  return getLocale() === 'en-US' ? PROMPT_TEXT_EN : PROMPT_TEXT_ZH
}

function buildFullPrompt(codes: string[]): string {
  const prompt = getPromptText()
  const codeList = codes.length > 0 ? codes.join('、') : '（无）'
  const header = getLocale() === 'en-US'
    ? `\n\nBelow is the code list — process each one (${codes.length} total):\n`
    : `\n\n下面是番号列表，请逐一处理（共 ${codes.length} 个）：\n`
  return prompt + header + codeList
}

interface Props {
  open: boolean
  result: ReconcileResult | null
  mdPath?: string
  /** 用户已全局忽略的对账未收录路径 */
  ignoredUnlistedPaths?: string[]
  onClose: () => void
  onOpenFile: (path: string) => void
  /** 在系统文件管理器中显示并选中文件（用于改名） */
  onRevealInFolder?: (path: string) => void
  /** 预览可清理广告的文件名 */
  onPreviewRenames: () => Promise<RenamePreviewItem[]>
  /** 执行改名 */
  onApplyRenames: (
    items: { path: string; newName: string }[]
  ) => Promise<{ ok: number; failed: { path: string; reason: string }[] }>
  /** 忽略某个未收录项（以后不再弹出提醒，但仍保留在左侧「未收录」分类中） */
  onIgnoreUnlisted?: (path: string) => void | Promise<void>
  /** 取消忽略 */
  onUnignoreUnlisted?: (path: string) => void | Promise<void>
  /** 打开外部链接（如 Grok） */
  onOpenExternal?: (url: string) => void
  /** 关闭对账弹窗并打开库设置（片单 Excel tab），用于重新加载/配置片单 */
  onOpenLibrarySettings?: () => void
}

export default function ReconcileDialog({
  open,
  result,
  mdPath,
  ignoredUnlistedPaths = [],
  onClose,
  onOpenFile,
  onRevealInFolder,
  onPreviewRenames,
  onApplyRenames,
  onIgnoreUnlisted,
  onUnignoreUnlisted,
  onOpenExternal,
  onOpenLibrarySettings
}: Props) {
  const [previews, setPreviews] = useState<RenamePreviewItem[] | null>(null)
  const [applying, setApplying] = useState(false)
  const [applyResult, setApplyResult] = useState<{ ok: number; failed: number } | null>(null)
  const [copied, setCopied] = useState(false)
  const [promptCopied, setPromptCopied] = useState(false)
  const [showIgnored, setShowIgnored] = useState(false)
  const [pendingIgnores, setPendingIgnores] = useState<Set<string>>(new Set())

  if (!open || !result) return null

  const missing = result.entries.filter((e) => e.kind === 'missing')
  const unlisted = result.unlisted
  const hasAny = missing.length > 0 || unlisted.length > 0

  // 未收录番号（去重），用于生成 AI 提示词
  const unlistedCodes = [
    ...new Set(
      unlisted
        .map((u) => extractCode(u.fileName))
        .filter((c): c is string => !!c)
    )
  ]
  const fullPrompt = buildFullPrompt(unlistedCodes)

  async function handlePreview() {
    setApplyResult(null)
    setPreviews(null)
    const items = await onPreviewRenames()
    setPreviews(items)
  }

  async function handleApply() {
    if (!previews || previews.length === 0) return
    setApplying(true)
    try {
      const r = await onApplyRenames(previews)
      setApplyResult({ ok: r.ok, failed: r.failed.length })
      setPreviews(null)
    } finally {
      setApplying(false)
    }
  }

  /** 一键复制所有未收录番号（中文逗号间隔） */
  async function handleCopyUnlistedCodes() {
    const text = unlistedCodes.join('，')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2500)
    } catch {
      /* 剪贴板不可用时静默 */
    }
  }

  function handleCopyPrompt() {
    try {
      void navigator.clipboard.writeText(fullPrompt)
      setPromptCopied(true)
      setTimeout(() => setPromptCopied(false), 1600)
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div
        className="bg-ink-800 rounded-xl w-[620px] max-w-[94vw] max-h-[86vh] flex flex-col overflow-hidden shadow-card animate-fadeIn"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-5 pb-3 border-b border-white/5">
          <div className="text-white font-semibold text-lg">{t('reconcile.title')}</div>
          <div className="text-white/50 text-xs mt-1">{t('reconcile.description')}</div>
        </div>

        <div className="flex-1 overflow-auto p-5 thin-scroll">
          {!hasAny ? (
            <div className="text-white/60 text-sm py-8 text-center">{t('reconcile.allMatch')}</div>
          ) : null}

          {missing.length > 0 ? (
            <div className="mb-6">
              <div className="text-red-400 text-sm font-medium mb-2">
                {t('reconcile.videoMissing', { count: missing.length })}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {missing.map((m) => (
                  <button
                    key={`${m.category}-${m.code}`}
                    className="px-2 py-1 rounded bg-red-600/20 hover:bg-red-600/40 text-white/90 text-xs"
                    title={m.description}
                    onClick={() => mdPath && onOpenFile(mdPath)}
                  >
                    {m.code}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {unlisted.length > 0 ? (
            <div>
              <div className="text-amber-400 text-sm font-medium mb-1">
                {t('reconcile.fileUntracked', { count: unlisted.length })}
              </div>
              <p className="text-white/45 text-xs mb-4">{t('reconcile.guideDesc')}</p>

              {/* ===== Step 1：复制未收录番号 ===== */}
              <section className="mb-5">
                <div className="flex items-center gap-2 mb-2">
                  <span className="w-5 h-5 rounded-md bg-brand/20 text-brand text-[11px] font-bold flex items-center justify-center shrink-0">1</span>
                  <h3 className="text-white font-medium text-sm">{t('reconcile.step1.title')}</h3>
                </div>
                <p className="text-white/50 text-[12px] leading-relaxed mb-3 ml-7">{t('reconcile.step1.desc')}</p>
                <div className="ml-7">
                  <div className="flex flex-wrap gap-1.5 mb-3">
                    {unlisted.map((u) => (
                      <div
                        key={u.path}
                        className="inline-flex items-center rounded bg-amber-500/20 text-white/90 text-xs overflow-hidden"
                      >
                        <button
                          className="px-2 py-1 hover:bg-amber-500/40"
                          title={`${u.path}\n${t('reconcile.fileClickHint')}`}
                          onClick={() => onRevealInFolder?.(u.path)}
                        >
                          {u.fileName}
                        </button>
                        {onIgnoreUnlisted ? (
                          <button
                            className="px-1.5 py-1 hover:bg-amber-500/40 text-white/50 hover:text-white disabled:opacity-40"
                            title={t('reconcile.ignoreHint')}
                            disabled={pendingIgnores.has(u.path)}
                            onClick={async () => {
                              setPendingIgnores((prev) => new Set(prev).add(u.path))
                              try {
                                await onIgnoreUnlisted(u.path)
                              } finally {
                                setPendingIgnores((prev) => {
                                  const next = new Set(prev)
                                  next.delete(u.path)
                                  return next
                                })
                              }
                            }}
                          >
                            {t('reconcile.ignore')}
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      className="px-3 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-white text-xs font-medium"
                      onClick={handleCopyUnlistedCodes}
                      title={t('reconcile.copyCodesHint')}
                    >
                      {copied ? t('reconcile.copySuccess') : t('reconcile.copyCodes')}
                    </button>
                    <button
                      className="px-3 py-1.5 rounded-lg bg-white/8 hover:bg-white/15 text-white/90 text-xs font-medium ring-1 ring-white/10 transition-colors"
                      onClick={handlePreview}
                      disabled={applying}
                    >
                      {t('reconcile.cleanAds')}
                    </button>
                  </div>
                  {copied ? (
                    <div className="text-emerald-400 text-[11px] mt-1.5">
                      ✓ {t('reconcile.copiedCount', { count: unlisted.length })}
                    </div>
                  ) : null}

                  {applyResult ? (
                    <div className="mt-2 text-xs">
                      <span className="text-brand">{t('reconcile.renameSuccess', { count: applyResult.ok })}</span>
                      {applyResult.failed > 0 ? (
                        <span className="text-amber-400 ml-2">{t('reconcile.renameFailed', { count: applyResult.failed })}</span>
                      ) : null}
                      <span className="text-white/40 ml-2">{t('reconcile.rescanAfterEffect')}</span>
                    </div>
                  ) : null}

                  {previews !== null ? (
                    <div className="mt-3">
                      {previews.length === 0 ? (
                        <div className="text-white/50 text-xs">{t('reconcile.noAdsFound')}</div>
                      ) : (
                        <>
                          <div className="text-white/80 text-xs mb-2">
                            {t('reconcile.aboutToRename', { count: previews.length })}
                          </div>
                          <div className="max-h-40 overflow-auto thin-scroll rounded bg-black/20 p-2 space-y-1">
                            {previews.map((p) => (
                              <div key={p.path} className="text-[11px] leading-relaxed">
                                <span className="text-white/40 line-through">{p.oldName}</span>
                                <span className="text-brand mx-1">→</span>
                                <span className="text-white/90">{p.newName}</span>
                              </div>
                            ))}
                          </div>
                          <div className="flex gap-2 mt-2">
                            <button
                              className="px-3 py-1 rounded-lg bg-brand hover:bg-brand-hover text-white text-xs font-medium"
                              onClick={handleApply}
                              disabled={applying}
                            >
                              {applying ? t('reconcile.renaming') : t('reconcile.confirmRename', { count: previews.length })}
                            </button>
                            <button
                              className="px-3 py-1 rounded-lg bg-ink-700 hover:bg-ink-600 text-white text-xs"
                              onClick={() => setPreviews(null)}
                            >
                              {t('app.cancel')}
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              </section>

              {/* ===== Step 2：用 AI 提示词生成简介 ===== */}
              <section className="mb-5">
                <div className="flex items-center gap-2 mb-2">
                  <span className="w-5 h-5 rounded-md bg-brand/20 text-brand text-[11px] font-bold flex items-center justify-center shrink-0">2</span>
                  <h3 className="text-white font-medium text-sm">{t('reconcile.step2.title')}</h3>
                </div>
                <p className="text-white/50 text-[12px] leading-relaxed mb-3 ml-7">{t('reconcile.step2.desc')}</p>
                <div className="ml-7 space-y-3">
                  <div className="rounded-xl bg-ink-900/60 ring-1 ring-white/5 overflow-hidden">
                    <div className="flex items-center justify-between px-3 py-2 border-b border-white/5">
                      <span className="text-white/60 text-xs">{t('reconcile.step2.promptLabel')}</span>
                      <button
                        onClick={handleCopyPrompt}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs transition ${
                          promptCopied
                            ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/40'
                            : 'bg-white/5 text-white/70 hover:bg-white/10 hover:text-white'
                        }`}
                      >
                        <Icon name="copy" size={12} />
                        {promptCopied ? t('app.copied') : t('reconcile.step2.copyPrompt')}
                      </button>
                    </div>
                    <pre className="px-3 py-3 text-[12px] text-white/75 leading-relaxed whitespace-pre-wrap font-mono max-h-56 overflow-y-auto thin-scroll">
                      {fullPrompt}
                    </pre>
                  </div>
                  {onOpenExternal ? (
                    <button
                      onClick={() => onOpenExternal(GROK_URL)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm bg-brand text-ink-900 font-medium hover:bg-brand/90 transition shrink-0"
                    >
                      <Icon name="external" size={14} />
                      {t('reconcile.step2.openGrok')}
                    </button>
                  ) : null}
                </div>
              </section>

              {/* ===== Step 3：更新片单 Excel ===== */}
              <section className="mb-2">
                <div className="flex items-center gap-2 mb-2">
                  <span className="w-5 h-5 rounded-md bg-brand/20 text-brand text-[11px] font-bold flex items-center justify-center shrink-0">3</span>
                  <h3 className="text-white font-medium text-sm">{t('reconcile.step3.title')}</h3>
                </div>
                <p className="text-white/50 text-[12px] leading-relaxed mb-3 ml-7">{t('reconcile.step3.desc')}</p>
                <div className="ml-7 flex flex-wrap items-center gap-2">
                  {mdPath ? (
                    <button
                      className="px-3 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-white text-xs font-medium"
                      onClick={() => onOpenFile(mdPath)}
                    >
                      {t('reconcile.step3.openIntro')}
                    </button>
                  ) : null}
                  {onOpenLibrarySettings ? (
                    <button
                      className="px-3 py-1.5 rounded-lg bg-white/8 hover:bg-white/15 text-white/90 text-xs font-medium ring-1 ring-white/10 transition-colors"
                      onClick={onOpenLibrarySettings}
                    >
                      {t('reconcile.step3.openSettings')}
                    </button>
                  ) : null}
                </div>
                <p className="ml-7 text-white/35 text-[11px] mt-2">{t('reconcile.step3.rescanHint')}</p>
              </section>

              {/* 已忽略项目管理 */}
              {ignoredUnlistedPaths.length > 0 ? (
                <div className="mt-4">
                  <button
                    className="text-white/50 text-xs hover:text-white flex items-center gap-1"
                    onClick={() => setShowIgnored((v) => !v)}
                  >
                    <span>{showIgnored ? '▾' : '▸'}</span>
                    {t('reconcile.ignoredCount', { count: ignoredUnlistedPaths.length })}
                  </button>
                  {showIgnored ? (
                    <div className="mt-2 max-h-40 overflow-auto thin-scroll rounded bg-black/20 p-2 space-y-1">
                      {ignoredUnlistedPaths.map((p) => (
                        <div key={p} className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="text-white/70 truncate" title={p}>
                            {p.split(/[/\\]/).pop() ?? p}
                          </span>
                          {onUnignoreUnlisted ? (
                            <button
                              className="shrink-0 px-1.5 py-0.5 rounded hover:bg-white/10 text-white/60 hover:text-white disabled:opacity-40"
                              disabled={pendingIgnores.has(p)}
                              onClick={async () => {
                                setPendingIgnores((prev) => new Set(prev).add(p))
                                try {
                                  await onUnignoreUnlisted(p)
                                } finally {
                                  setPendingIgnores((prev) => {
                                    const next = new Set(prev)
                                    next.delete(p)
                                    return next
                                  })
                                }
                              }}
                            >
                              {t('reconcile.unignore')}
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 p-4 border-t border-white/5">
          <button
            className="px-4 py-1.5 rounded-lg bg-ink-700 hover:bg-ink-600 text-white text-sm"
            onClick={onClose}
          >
            {t('reconcile.iKnow')}
          </button>
        </div>
      </div>
    </div>
  )
}
