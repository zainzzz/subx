import { readdirSync, statSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { join, relative, basename, dirname } from 'path'
import { useDb } from './db'
import { VideoService } from './video'
import { TaskService, globalTaskQueue } from './task'
import { ConfigService } from './config'
import { v4 as uuidv4 } from 'uuid'
import OpenCC from 'opencc-js'

const VIDEO_EXTENSIONS = ['.mkv', '.mp4', '.avi', '.webm', '.ts', '.mov', '.m4v']

// 简体中文外挂命名
const SIMPLIFIED_PATTERNS = [
  /\.zh[-_]?cn\.(srt|ass|ssa|vtt)$/i,
  /\.zh[-_]?hans\.(srt|ass|ssa|vtt)$/i,
  /\.chs\.(srt|ass|ssa|vtt)$/i,
  /\.sc\.(srt|ass|ssa|vtt)$/i,
]

// 繁体中文外挂命名
const TRADITIONAL_PATTERNS = [
  /\.zh[-_]?tw\.(srt|ass|ssa|vtt)$/i,
  /\.zh[-_]?hk\.(srt|ass|ssa|vtt)$/i,
  /\.zh[-_]?hant\.(srt|ass|ssa|vtt)$/i,
  /\.cht\.(srt|ass|ssa|vtt)$/i,
  /\.tc\.(srt|ass|ssa|vtt)$/i,
  /\.big5\.(srt|ass|ssa|vtt)$/i,
]

// 简体内嵌轨 language code (ffprobe tags.language)
const SIMPLIFIED_LANGS = new Set(['zh-cn', 'zh-hans', 'chs', 'sc'])
// 繁体内嵌轨 language code
const TRADITIONAL_LANGS = new Set(['zh-tw', 'zh-hk', 'zh-hant', 'cht', 'tc'])
// 'chi'/'zh' 无法区分简繁 — 视为已有中文(跳过), 避免 Emby 已能播放的内嵌中文被误翻译

type ExternalChinese = 'simplified' | 'traditional' | 'none'
type OpenCCFrom = 't' | 'hk' | 'tw'

interface EmbeddedProbe {
  simplified: boolean
  traditional: boolean
  traditionalTrack?: number
  englishTrack?: number
}

export interface ScanResult {
  scanned: number
  skippedHasSub: number       // 已有简体(外挂或内嵌)
  skippedHasTask: number
  skippedNoTrack: number      // 无任何中文且无英文文本轨
  submitted: number           // AI 翻译(受 maxBatch 约束)
  converted: number           // 繁→简转换(零成本, 不受 maxBatch 约束)
  details: Array<{
    filePath: string
    action: 'submitted' | 'converted' | 'skipped_has_sub' | 'skipped_has_task' | 'skipped_no_track' | 'skipped_batch_limit' | 'skipped_error'
    error?: string
  }>
}

// 递归扫描, 限定在 scanPaths 白名单子目录(相对 videoDir)
function collectVideoFiles(videoDir: string, scanPaths: string[]): string[] {
  const results: string[] = []
  function walk(dir: string) {
    let items: string[]
    try { items = readdirSync(dir) } catch { return }
    for (const item of items) {
      if (item.startsWith('.')) continue
      const fullPath = join(dir, item)
      let stats: ReturnType<typeof statSync>
      try { stats = statSync(fullPath) } catch { continue }
      if (stats.isDirectory()) {
        walk(fullPath)
      } else if (stats.isFile()) {
        const ext = item.substring(item.lastIndexOf('.')).toLowerCase()
        if (VIDEO_EXTENSIONS.includes(ext)) results.push(relative(videoDir, fullPath))
      }
    }
  }
  const roots = (scanPaths && scanPaths.length > 0) ? scanPaths : ['']
  for (const root of roots) walk(join(videoDir, root))
  return results
}

function cleanBase(filePath: string): string {
  const baseName = basename(filePath).replace(/\.[^.]+$/, '')
  return baseName.replace(/\.[a-zA-Z]{2,}(-[a-zA-Z]{2,})?$/, '')
}

// 检测外挂字幕: 简体优先于繁体
function detectExternalChinese(videoDir: string, filePath: string): ExternalChinese {
  const dir = join(videoDir, dirname(filePath))
  const baseName = basename(filePath).replace(/\.[^.]+$/, '')
  const clean = cleanBase(filePath)
  let entries: string[]
  try { entries = readdirSync(dir) } catch { return 'none' }
  let hasSimplified = false
  let hasTraditional = false
  for (const entry of entries) {
    if (entry.startsWith(baseName) || entry.startsWith(clean)) {
      if (SIMPLIFIED_PATTERNS.some(p => p.test(entry))) hasSimplified = true
      if (TRADITIONAL_PATTERNS.some(p => p.test(entry))) hasTraditional = true
    }
  }
  if (hasSimplified) return 'simplified'
  if (hasTraditional) return 'traditional'
  return 'none'
}

// 找繁体外挂文件真实路径
function findTraditionalExternalFile(videoDir: string, filePath: string): { path: string; from: OpenCCFrom } | null {
  const dir = join(videoDir, dirname(filePath))
  const baseName = basename(filePath).replace(/\.[^.]+$/, '')
  const clean = cleanBase(filePath)
  let entries: string[]
  try { entries = readdirSync(dir) } catch { return null }
  for (const entry of entries) {
    if ((entry.startsWith(baseName) || entry.startsWith(clean)) && TRADITIONAL_PATTERNS.some(p => p.test(entry))) {
      const lower = entry.toLowerCase()
      let from: OpenCCFrom = 't'
      if (/\.zh[-_]?hk\./.test(lower)) from = 'hk'
      else if (/\.zh[-_]?tw\./.test(lower)) from = 'tw'
      return { path: join(dir, entry), from }
    }
  }
  return null
}

// 检测内嵌中文轨 + 定位英文源轨
async function detectEmbeddedChinese(filePath: string): Promise<EmbeddedProbe> {
  try {
    const tracks = await VideoService.probeTracks(filePath)
    const supported = tracks.filter(t => t.isSupported)
    const lang = (l?: string) => (l || '').toLowerCase()
    let simplified = false, traditional = false, traditionalTrack: number | undefined
    for (const t of supported) {
      const l = lang(t.language)
      if (SIMPLIFIED_LANGS.has(l) || l === 'chi' || l === 'zh' || l === 'chinese') {
        // chi/zh 无法区分简繁 — 保守视为已有简体(跳过)
        if (!TRADITIONAL_LANGS.has(l)) simplified = true
      }
      if (TRADITIONAL_LANGS.has(l)) { traditional = true; if (traditionalTrack === undefined) traditionalTrack = t.index }
    }
    const english = supported.find(t => ['eng', 'en', 'english'].includes(lang(t.language)))
    const und = supported.find(t => ['und', '', 'undefined'].includes(lang(t.language)))
    const englishTrack = english?.index ?? und?.index ?? supported[0]?.index
    return { simplified, traditional, traditionalTrack, englishTrack }
  } catch {
    return { simplified: false, traditional: false }
  }
}

function hasExistingTask(filePath: string): boolean {
  const db = useDb()
  const row = db.prepare(`SELECT COUNT(*) as count FROM tasks WHERE file_path = ? AND status IN ('queued','extracting','parsing','translating','exporting','done')`).get(filePath) as any
  return row && row.count > 0
}

function buildOutputPath(videoDir: string, filePath: string): string {
  return join(videoDir, dirname(filePath), `${cleanBase(filePath)}.zh-CN.srt`)
}

// 繁→简转换: 读源字幕, opencc 转换, 输出 .zh-CN.srt
function convertTraditionalFile(srcPath: string, outputPath: string, from: OpenCCFrom): boolean {
  if (!existsSync(srcPath)) return false
  try {
    const content = readFileSync(srcPath, 'utf-8')
    const converter = OpenCC.Converter({ from, to: 'cn' })
    writeFileSync(outputPath, converter(content), 'utf-8')
    return true
  } catch (e) {
    console.error(`[Automation] Convert failed ${srcPath}:`, e)
    return false
  }
}

export const AutomationService = {
  async scanAndSubmit(): Promise<ScanResult> {
    const videoDir = process.env.VIDEO_DIR || '/data'
    const config = await ConfigService.getConfig()
    const result: ScanResult = { scanned: 0, skippedHasSub: 0, skippedHasTask: 0, skippedNoTrack: 0, submitted: 0, converted: 0, details: [] }
    const videoFiles = collectVideoFiles(videoDir, config.scanPaths || ['links'])
    result.scanned = videoFiles.length
    const maxBatch = config.automationMaxBatch || 10
    const model = config.automationModel || config.defaultModel
    const targetLang = config.targetLanguage || 'zh-CN'
    let submitCount = 0

    for (const filePath of videoFiles) {
      if (hasExistingTask(filePath)) { result.skippedHasTask++; continue }

      // 分层判定: 简体(外挂/内嵌) → skip; 繁体 → 转换; 无中文 → AI 翻译
      const external = detectExternalChinese(videoDir, filePath)
      if (external === 'simplified') { result.skippedHasSub++; continue }

      const embedded = await detectEmbeddedChinese(join(videoDir, filePath))
      if (embedded.simplified) { result.skippedHasSub++; continue }

      const outputPath = buildOutputPath(videoDir, filePath)
      if (existsSync(outputPath)) { result.skippedHasSub++; continue }   // 已转换过

      const hasTraditional = external === 'traditional' || embedded.traditional
      if (hasTraditional) {
        // 繁→简转换: 零成本, 不受 maxBatch 约束
        let srcPath: string | null = null
        let from: OpenCCFrom = 't'
        if (external === 'traditional') {
          const found = findTraditionalExternalFile(videoDir, filePath)
          if (found) { srcPath = found.path; from = found.from }
        } else if (embedded.traditionalTrack !== undefined) {
          const tempDir = join(process.cwd(), 'temp')
          if (!existsSync(tempDir)) mkdirSync(tempDir, { recursive: true })
          const tempPath = join(tempDir, `conv-${basename(filePath)}-${embedded.traditionalTrack}.srt`)
          try { await VideoService.extractSubtitle(filePath, embedded.traditionalTrack, tempPath); srcPath = tempPath } catch (e) { console.error(`[Automation] Extract traditional track failed:`, e) }
        }
        if (srcPath && convertTraditionalFile(srcPath, outputPath, from)) {
          result.converted++; result.details.push({ filePath, action: 'converted' })
        } else {
          result.details.push({ filePath, action: 'skipped_error', error: 'convert failed' })
        }
        continue
      }

      // 无任何中文 → AI 翻译(需英文/und 文本轨), 受 maxBatch 约束
      if (submitCount >= maxBatch) { result.details.push({ filePath, action: 'skipped_batch_limit' }); continue }
      const trackIndex = embedded.englishTrack
      if (trackIndex === undefined) { result.skippedNoTrack++; result.details.push({ filePath, action: 'skipped_no_track' }); continue }
      try {
        const taskId = uuidv4()
        await TaskService.createTask({ taskId, filePath, sourceType: 'embedded', trackIndex, model, targetLanguage: targetLang, outputMode: 'translated', stylePreset: 'default' })
        globalTaskQueue.add(taskId, { apiKey: config.apiKey, baseUrl: config.apiBaseUrl }).catch(err => console.error(`[Automation] Task ${taskId} failed:`, err))
        submitCount++; result.submitted++
        result.details.push({ filePath, action: 'submitted' })
      } catch (e: any) { result.details.push({ filePath, action: 'skipped_error', error: e.message }) }
    }
    this.logScan(result)
    console.log(`[Automation] Scan: ${result.scanned} scanned, skipSub=${result.skippedHasSub}, converted=${result.converted}, submitted=${result.submitted}, noTrack=${result.skippedNoTrack}, hasTask=${result.skippedHasTask}`)
    return result
  },
  logScan(result: ScanResult) {
    try {
      const db = useDb()
      db.prepare(`INSERT INTO automation_logs (scanned, skipped_has_sub, skipped_has_task, skipped_no_track, submitted, details) VALUES (?, ?, ?, ?, ?, ?)`).run(result.scanned, result.skippedHasSub, result.skippedHasTask, result.skippedNoTrack, result.submitted, JSON.stringify(result.details.slice(0, 50)))
    } catch (e) { console.error('[Automation] Failed to log scan:', e) }
  },
  getRecentLogs(limit: number = 20): any[] {
    const db = useDb()
    return db.prepare(`SELECT * FROM automation_logs ORDER BY scan_time DESC LIMIT ?`).all(limit)
  },
}

class AutomationScheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private initialTimer: ReturnType<typeof setTimeout> | null = null
  private running = false
  start(intervalMinutes: number) {
    this.stop()
    if (intervalMinutes <= 0) return
    console.log(`[Automation] Scheduler started, interval: ${intervalMinutes} minutes`)
    this.initialTimer = setTimeout(() => this.runScan(), 10_000)
    this.timer = setInterval(() => this.runScan(), intervalMinutes * 60 * 1000)
  }
  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    if (this.initialTimer) { clearTimeout(this.initialTimer); this.initialTimer = null }
  }
  isRunning(): boolean { return this.running }
  private async runScan() {
    if (this.running) return
    this.running = true
    try {
      const config = await ConfigService.getConfig()
      if (!config.automationEnabled) return
      await AutomationService.scanAndSubmit()
    } catch (e) { console.error('[Automation] Scheduled scan failed:', e) }
    finally { this.running = false }
  }
}

export const globalAutomationScheduler = new AutomationScheduler()
