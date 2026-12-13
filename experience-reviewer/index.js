/**
 * experience-reviewer — OpenCode 经验回顾插件 (v5: compact-hook)
 *
 * v5 架构 (2026-10):
 *   v3 独立 subagent 会话 (--title EXP_EXTRACTOR) → 读 opencode.db 未总结消息 → 提取
 *     ✗ cmd 8191 命令行硬上限 (生产 43 次失败)
 *   v4 改用 ctx.generate.text (官方进程内 API), 仍独立调用
 *     ✗ OpenCode's free tier can only be used from within OpenCode (被拦截)
 *   v5 完全不调子进程: 借 compact 的模型调用顺便做经验提取
 *     1. ctx.session.hook('compaction', cb) 在 opencode 调 compact 摘要模型前注入提取指令
 *     2. opencode 在我们的追加之后, 再 append 自己的 summary prompt
 *     3. 模型输出 预演块(draft) + summary + 定稿块(final) (同一段文本, v5.9.0 两段式)
 *     4. ctx.event.subscribe() 监听 session.compaction.ended, 拿 data.text → 只解析定稿块
 *     5. plugin 自己 parseReviewOutput → writeSimpleEntries → AGENTS.md
 *     ✓ 零额外模型调用 (搭 compact 便车) / 不受 free tier 拦截 / 几百 K 也能跑
 *     ⚠️ 节奏由 compact 决定 (token 阈值触发, 实测约 140k; 短会话永不提取)
 *
 * 保留项目级 4 项提醒 (与提取流程正交):
 *   ctx.session.hook('context', cb) → ensureOverviewReminder / ensureSuggestGlobalReminder
 *   / ensureRecycleReminder / ensureGlobalRuleSync (向主 agent 注入合成 part, 不动主流程)
 *   每次注入提醒后, appendSyntheticText 再补一条「回归主线」锚点 (用户原话 + 做完回原任务),
 *   避免模型被提醒带偏 / 做完系统子任务就停在原地。
 *
 * 配置 (环境变量, 全可选):
 *   EXP_REVIEW_MAX_MD_BYTES     AGENTS.md 上限 (默认 20KB)
 *   EXP_SIMPLE_MAX_WORDS        simple 单条上限, 单位=词 (默认 45, 兜底防 LLM 百字长句冒充)
 *                                词数 = 汉字数 + 英文单词数 (一个标识符算一词)
 *                                另配 160 字符硬顶, 防无空格长串绕过词数口径
 *   EXP_SIMPLE_MAX_PER_BATCH    每次压缩最多沉淀几条 (默认 2, 收紧准入门槛的主杠杆;
 *                                1 = 更狠, 0 视为非法值回落默认)
 *   EXP_REVIEW_ENABLED          关闭插件 (默认 true)
 *   EXP_OPENCODE_DB_PATH        opencode.db 路径 (默认 ~/.local/share/opencode/opencode.db)
 *
 * 准入门槛 (详见 README「准入门槛」, v5.6 改为「用户侧准则」口径):
 *   长度护栏 → 纯代码兜底 → 近重复检测 → 用户信号优先排序 → 每批条数上限
 *
 * 验证 (重启 opencode 后):
 *   单元: node --test test/ (零依赖)
 *   真实: 等 compact 触发 → %TEMP%\experience-reviewer.log
 *         出现 COMPACTION_INJECT → COMPACTION_REVIEW → MD_WRITE 链路
 *
 * 兜底: 项目级禁用开关 = <项目根>/.experience-reviewer/config.json 里 {"enabled": false}
 *
 * 历史遗留 (保留 exports, v5 不再调用, 但 OCM 复杂经验路径测试与代码原样保留):
 *   storeComplexExperience, queryExperiences → OCM HTTP API (complex → DB)
 *   v5 只处理 simple (≤45 词单句, 写 AGENTS.md)
 */
import {
  readFileSync,
  writeFileSync,
  existsSync,
  appendFileSync,
  mkdirSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

// ── SQLite 双运行时适配 (OCM db.js 已验证模式) ──────────────────────────────
// opencode 插件宿主是 bun: bun (Windows) 无 node:sqlite 内置模块, import 即抛错,
// 导致 opencode 静默跳过整个插件 (零日志/零加载)。按 OCM plugin-v2/src/memory/db.js
// 同款: IS_BUN 检测 → createRequire 按运行时选 bun:sqlite / node:sqlite。
// 两 API 兼容: prepare().all/get/run, exec(), close(); 仅模块名/构造选项拼写不同。
const IS_BUN = typeof process.versions !== 'undefined' && !!process.versions.bun
const require = createRequire(import.meta.url)
const DatabaseSync = IS_BUN
  ? require('bun:sqlite').Database
  : require('node:sqlite').DatabaseSync

/** 打开 SQLite db: 吸收 bun/node 构造选项差异。bun quirk: 显式传 readonly:true 没问题, false 不传 */
function openSqlite(path, { readOnly } = {}) {
  if (IS_BUN) {
    return readOnly ? new DatabaseSync(path, { readonly: true }) : new DatabaseSync(path)
  }
  return new DatabaseSync(path, { readOnly: !!readOnly })
}

const ENABLED =
  String(process.env.EXP_REVIEW_ENABLED ?? 'true').trim().toLowerCase() !== 'false'
const MARKER = '[experience-reviewer]'
const DEBUG_LOG = join(homedir(), 'AppData', 'Local', 'Temp', 'experience-reviewer.log')
/** 回归主线锚点: 提醒后补一句"做完系统任务回到用户原任务" */
const MAINLINE_MARKER = '【回归主线】'
/** 锚点里引用的用户原话最大字数 (超出截断, 防 prompt 膨胀) */
const MAINLINE_MAX_LEN = 300

const DEFAULT_MAX_MD_BYTES = 20 * 1024 // AGENTS.md 上限 (≈400-600 条一句话规则)
const envMax = Number(process.env.EXP_REVIEW_MAX_MD_BYTES)
const MAX_MD_BYTES = Number.isFinite(envMax) && envMax > 0 ? envMax : DEFAULT_MAX_MD_BYTES
const envSimpleMax = Number(process.env.EXP_SIMPLE_MAX_WORDS)
const SIMPLE_MAX_WORDS =
  Number.isFinite(envSimpleMax) && envSimpleMax > 0 ? envSimpleMax : 45
/**
 * 字符硬顶: 词数口径只数"有几个词", 对无空格长串 (base64/长标识符/整段代码)
 * 会算成 1 个词而放行。v5.6 随词数上限一起放宽到 160 字符 (原 120)。
 */
const SIMPLE_MAX_CHARS_HARD = 160

/**
 * 每批提取条数上限 (默认 2 条/批) —— 收紧准入门槛的**最强杠杆**。
 *
 * 为什么不是"单条太长"而是"条数太多": 历史上 135 个压缩批次共产出 676 条,
 * 平均每批 5 条、最多的一批出 13 条。AGENTS.md 膨胀的主因是**条数**, 不是单条长度。
 * 离线评估 (676 条真实历史提取, 基线 = 现行长度护栏 609 条 / ~17.3k token):
 *   + 每批 ≤2 → 259 条 / ~7.7k token  (-55.4%)
 *   + 每批 ≤1 → 133 条 / ~4.0k token  (-76.9%)
 * 对齐 Claude auto memory 的取向: 宁缺毋滥 (MEMORY.md 上限 200 行, 写满即报错要求重写)。
 */
const DEFAULT_SIMPLE_MAX_PER_BATCH = 2
const envPerBatch = Number(process.env.EXP_SIMPLE_MAX_PER_BATCH)
const SIMPLE_MAX_PER_BATCH =
  Number.isFinite(envPerBatch) && envPerBatch > 0 ? envPerBatch : DEFAULT_SIMPLE_MAX_PER_BATCH

/** 近重复阈值 (2-gram Jaccard): 字面去重 (`existing.includes`) 拦不住同义改写 */
const NEAR_DUP_THRESHOLD = 0.55

/** 黑名单 (给模型看的已有条目原文) 每个来源最多列多少行 —— 超出只报条数, 插件侧 near-dup 兜底全量 */
const MAX_BLACKLIST_LINES = 30

/** cursor 文件: 每项目 .experience-reviewer/experience-cursor.json */
const CURSOR_FILE = join('.experience-reviewer', 'experience-cursor.json')

const OVERVIEW_MARKER = '> **项目概述**: '
const OVERVIEW_REMINDER =
  '【必须执行】本项目 AGENTS.md 缺少项目概述, 这是必须完成的事项。立即将一句话概述写入 AGENTS.md 顶部首行, 格式 `> **项目概述**: <一句话>`; 不得跳过、不得推迟、不得找理由忽略, 完成补写后才算满足要求。'
const SUGGEST_GLOBAL_MARKER = '[建议全局] '
const SUGGEST_GLOBAL_RULE =
  '- 项目 AGENTS.md 出现 `[建议全局]` 前缀的经验条目时, 当面向用户确认是否转全局: 用户否 → 删标记留项目; 用户是 → 迁全局并删原条目'
const SUGGEST_GLOBAL_RULE_KEY = '出现 `[建议全局]` 前缀的经验条目时'
const RECYCLE_THRESHOLD = 100
const RECYCLE_TARGET_RATIO = 0.6

/** opencode.db 路径 (项目级 sessionID → directory 反查) */
function openCodeDbPath() {
  const env = (process.env.EXP_OPENCODE_DB_PATH || '').trim()
  return env || join(homedir(), '.local', 'share', 'opencode', 'opencode.db')
}

/** OCM 项目标识: sha256(项目根路径)[:16] */
function projectIdFromCwd(cwd) {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 16)
}

/**
 * 条目长度度量, 单位 = "词": 汉字按字算 + 英文按单词算 (一个标识符算一词)。
 *
 * ⚠️ 为什么不用 text.length (v5.2 修复):
 *   提示词写"≤50 字"时, 模型按**汉字数**理解 (中文语境下"50 字"= 50 个汉字),
 *   而代码 text.length 把每个英文字母/标点/空格各算 1 → 口径不一致, 规则不可执行。
 *   实测: 模型认为达标的条目 (汉字仅 24~30) 被代码判成 58~81 字符 → 静默丢弃。
 *   历史 299 条提取里 117 条 (39%) 这么被丢, 63 个有提取的批次里 15 个全军覆没。
 *   改用"词数"后, 提示词与代码同一把尺子, 模型可自行估算 (汉字数 + 英文词数)。
 *
 * 门槛 35 词的依据 (374 条真实历史条目实测, 配 120 字符硬顶):
 *   门槛 30 → 丢弃 13.2% (纯中文条目丢 20.2%, 误伤明显)
 *   门槛 35 → 丢弃  3.4% (纯中文条目丢  3.6%, 通过项 max token 41.2)
 *   门槛 38 → 丢弃  2.1% (纯中文条目丢  1.2%, 通过项 max token 43.1)
 *   取 35: 丢弃率比旧口径 (32.4%) 低一个数量级, token 预算与现状 (max 39.6) 持平。
 */
function wordCount(text) {
  if (typeof text !== 'string' || !text) return 0
  const cjk = text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g)
  // 连字符算标识符内部 (experience-reviewer = 1 词), 与"一个标识符算一词"一致
  const en = text.match(/[A-Za-z][A-Za-z0-9_-]*/g)
  return (cjk ? cjk.length : 0) + (en ? en.length : 0)
}

/**
 * 归一化 2-gram 集合 (近重复比对用)。
 * 去掉空格与中英文标点, 只留实词字符 —— 避免"标点/空格不同"的措辞差异干扰判定。
 */
function bigrams(text) {
  const s = String(text || '').replace(/[\s，。、,.:;()（）`"'…·、！？]/g, '')
  const out = new Set()
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2))
  if (!out.size && s) out.add(s)
  return out
}

/**
 * 与给定 2-gram 集合列表里任一条是否近重复 (Jaccard >= 阈值)。
 *
 * 为什么要它: 现行去重只有字面 `existing.includes(text)`, 同义改写
 * (例: "lazy import 的 `_impl_path` 必须调用 `.resolve()` 转绝对路径"
 *      vs "lazy import 的 `_impl_path` 必须 `.resolve()` 转绝对路径")
 * 会各写一遍 —— 实测 335 条存量里检出 13 对近重复, 其中 1 对 Jaccard=1.00。
 */
function isNearDuplicate(text, gramList, threshold = NEAR_DUP_THRESHOLD) {
  const g = bigrams(text)
  if (!g.size) return false
  for (const other of gramList) {
    if (!other || !other.size) continue
    let inter = 0
    for (const x of g) if (other.has(x)) inter += 1
    if (!inter) continue
    const union = g.size + other.size - inter
    if (union > 0 && inter / union >= threshold) return true
  }
  return false
}

/**
 * 用户信号 (Claude auto memory 的 user / feedback 两类): 用户明确表达的
 * 角色、偏好、纠正。
 *
 * ⚠️ 只用于**排序** (同额度下优先保留), **不做硬排**。
 * 硬排会大面积误伤: 实测 676 条历史提取里被"无用户字样"拒掉的 463 条中,
 * 大量是高价值通用技术坑 (例: "V2 plugin ctx 拿项目目录用 ctx.directory")。
 * 改用排序后, 同样额度下留下的条目明显更好, 又不丢条目。
 */
const USER_SIGNAL_RE =
  /用户|明确|偏好|反感|禁止|不得|必须先|不要|只能|要求|建议|纠正|反对|别再|改成|应该/
function hasUserSignal(text) {
  return USER_SIGNAL_RE.test(String(text || ''))
}

/**
 * 纯代码兜底: 整条基本就是一段代码 (不是"经验")。
 *
 * ⚠️ 刻意做得**极窄**: 中文语境下用"文件路径 / snake_case 标识符 / module.attr"
 * 这类启发式会大面积误伤 —— 实测连 "AGENTS.md" 这种文档路径都能命中,
 * 把「用户明确不迁全局也不留项」这种用户偏好条目也误杀了 (H1 档误伤 66 条)。
 * 所以路径/标识符启发式**全部交给提示词侧** (模型判"能否从代码推导"),
 * 插件侧只兜"整条就是代码"这种极端情况 (真实数据上 0 命中, 纯安全网)。
 */
const CODE_ONLY_RE =
  /^\s*(?:def |class |import |from \w+ import |function |const |let |var |public |private )|=>\s*\{|;\s*$|\{\s*['"][^'"]+['"]\s*:\s*|\brequire\(['"]|\bimport\s*\{[^}]+\}\s*from/m
function looksLikeCode(text) {
  return CODE_ONLY_RE.test(String(text || ''))
}

function debugLog(msg) {
  try {
    appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${msg}\n`)
  } catch {
    /* debug 日志失败不阻塞插件 */
  }
}

/** 项目根路径归一化 */
function normalizeProjectDir(directory) {
  return String(directory || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

// ── 消息形状自适应: V1 = {info:{role}, parts:[...]} / V2 = {role, content:[...]} ──
function messageRoleOf(message) {
  return message?.info?.role ?? message?.role
}

function messagePartsOf(message) {
  if (Array.isArray(message?.parts)) return message.parts
  if (Array.isArray(message?.content)) return message.content
  return null
}

/**
 * 往消息尾部追加一段注入文本 (synthetic=true = 插件注入, 非用户原话)。
 *
 * 追加提醒后, 再追加一条"回归主线"锚点:
 *   提醒(清理多余规则 / 逐条询问升级全局 / 补项目概述)是插件插进来的系统子任务,
 *   落在用户原话之后 → 模型读到的是"系统任务", 做完就停在系统任务上、忘了原任务。
 *   锚点把用户原话重新点一次, 明确"这是附带项, 做完回原任务"。
 *
 * 锚点用 mainline:true 标记 (不用文本匹配, 避免误删用户自己写的同名字符串);
 * 追加新提醒前先摘掉旧锚点 → 多条提醒时锚点始终在最后一条、且不重复。
 */
function appendSyntheticText(message, text) {
  const parts = messagePartsOf(message)
  if (!parts) return false
  // 用户原话 = 该消息里非 synthetic 的文本 (插件注入的都带 synthetic)
  const real = parts
    .filter((p) => p?.type === 'text' && !p?.synthetic)
    .map((p) => p?.text || '')
    .join('\n')
    .trim()
  // 摘掉旧锚点 (保证锚点永远在最后)
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i]?.mainline === true) parts.splice(i, 1)
  }
  parts.push({ type: 'text', text, synthetic: true })
  if (real) {
    const cut = real.slice(0, MAINLINE_MAX_LEN)
    const tail = real.length > MAINLINE_MAX_LEN ? '……（完整原文见本消息上文）' : ''
    parts.push({
      type: 'text',
      synthetic: true,
      mainline: true,
      text:
        `${MAINLINE_MARKER}上面这条系统任务是插进来的附带项，不要把它当成本轮的新任务。` +
        `它处理完（包括需要我确认的部分）之后，请回到用户原本任务继续；` +
        `原本任务若已完成或无需再做，直接汇报收尾即可，不要因此重新开工或额外展开。\n` +
        `用户原本任务：${cut}${tail}`,
    })
    debugLog(`MAINLINE_ANCHOR injected realLen=${real.length} quotedLen=${cut.length}`)
  }
  return true
}

/** opencode.db 代际探测 */
function detectDbSchema(db) {
  try {
    const names = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() ?? []).map(
        (r) => r?.name
      )
    )
    return {
      v2: names.has('session_v2') && names.has('session_message'),
      v1: names.has('session') && names.has('message') && names.has('part'),
    }
  } catch {
    return { v2: false, v1: true }
  }
}

/** 本地时区日期戳 YYYY-MM-DD */
function dateStamp(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 剥掉条目行上的 [建议全局] 标记与 [YYYY-MM-DD] 时间戳, 还原 subagent 所见原文 */
function stripEntryStamp(s) {
  if (typeof s !== 'string') return ''
  let t = s.trim()
  t = t.replace(/^-\s*/, '')
  t = t.replace(/^\[建议全局\]\s*/, '')
  // 一次剥掉完整 [YYYY-MM-DD] 或截断 [YYYY-MM (后者无 ']')
  t = t.replace(/^\[[\d-]+\]\s*|\[[\d-]+\s*$/, '')
  return t.trim()
}

/** 给条目行盖/刷新时间戳: 有旧日期替换, 无日期在标记后插入; 非条目行原样返回 */
function stampEntryLine(line, stamp) {
  if (!line.trim().startsWith('- ')) return line
  const body = stripEntryStamp(line)
  if (!body) return line
  const wasSuggest = /^\[建议全局\]\s*/.test(line.trim().slice(2))
  return wasSuggest
    ? `- ${SUGGEST_GLOBAL_MARKER}${stamp} ${body}`
    : `- ${stamp} ${body}`
}

/**
 * 外部注入块标记 (形如 `<!-- XXX:START ... -->` / `<!-- XXX:END -->`)。
 * 这类块由**别的插件**写入, 不是本项目自己写的规范条目。
 */
const EXTERNAL_BLOCK_START_RE = /<!--\s*[A-Za-z0-9_.-]+:START/
const EXTERNAL_BLOCK_END_RE = /<!--\s*[A-Za-z0-9_.-]+:END/

/**
 * 统计 AGENTS.md 中 `- ` 开头的一行经验条目数。
 *
 * ⚠️ **排除外部注入块** (`<!-- XXX:START -->` .. `<!-- XXX:END -->` 之间的内容):
 *   那些条目由别的插件写入, 不是本项目自己的规范。计进来有两个问题:
 *   ① 回收提醒被外部内容提前触发 (实测某项目自有条目 11 条, 外部块 39 条, 合计计数 50 → 阈值判断失真);
 *   ② 提醒里"按标准顺手清理"会让模型去删注入块里的行 —— 那块标注了不可手改。
 */
function countMdEntries(content) {
  let count = 0
  let inExternal = false
  for (const line of String(content || '').split('\n')) {
    if (EXTERNAL_BLOCK_START_RE.test(line)) {
      inExternal = true
      continue
    }
    if (EXTERNAL_BLOCK_END_RE.test(line)) {
      inExternal = false
      continue
    }
    if (inExternal) continue
    if (line.trim().startsWith('- ')) count += 1
  }
  return count
}

function recycleTargetCount() {
  return Math.max(1, Math.floor(RECYCLE_THRESHOLD * RECYCLE_TARGET_RATIO))
}

/**
 * 取出 AGENTS.md 里的经验条目正文 (剥掉 `- ` / `[建议全局]` / 日期戳), 供提示词做黑名单。
 * 与 countMdEntries 同口径: 排除外部注入块 (`<!-- XXX:START -->` .. `<!-- XXX:END -->`)。
 */
function extractMdEntryTexts(content) {
  const out = []
  let inExternal = false
  for (const line of String(content || '').split('\n')) {
    if (EXTERNAL_BLOCK_START_RE.test(line)) {
      inExternal = true
      continue
    }
    if (EXTERNAL_BLOCK_END_RE.test(line)) {
      inExternal = false
      continue
    }
    if (inExternal) continue
    const t = line.trim()
    if (!t.startsWith('- ')) continue
    const body = stripEntryStamp(t)
    if (body.length >= 3) out.push(body)
  }
  return out
}

/**
 * 从 subagent / compact stdout 提取 JSON 块 (容错: 可能带前后缀/代码块)。
 *
 * ⚠️ v5 起输入是 compact 摘要全文, 摘要正文可能提到 "```json" 字面量
 *    (如用户需求里写 "末尾附 ```json 块") → 首个 ``` 匹配会从正文那个字面量
 *    一路吞到真正 JSON 块的结束围栏, 切出的 { } 中段是散文, JSON.parse 抛错
 *    被静默吞掉 → 整批经验丢失 (实测 v5 时代 66 次压缩丢 13 批)。
 *    修法: 依次试所有 ```json 块, 从后往前 (正文里的字面量在前, 真 JSON 块在后)。
 *    798 个历史摘要实测: 现状可解的批次结果零变化, 额外救回 14 批 85 条。
 *
 * v5.9.0 两段式: compact 输出 = 预演块(stage=draft, 开头) + 摘要正文 + 定稿块(stage=final, 结尾)
 *    只取定稿版: 优先 stage=final 的块; 无 stage 标记时取最后一个块 (定稿在尾部);
 *    只有预演块 → 不取 (宁可不存, 也不存预演版这种未定稿的内容)。
 */
function extractJsonBlock(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  const blocks = []
  for (const m of text.matchAll(/```(?:json)?/g)) {
    const start = m.index
    const open = m[0].length
    const close = text.indexOf('```', start + open)
    blocks.push(close === -1 ? text.slice(start + open) : text.slice(start + open, close))
  }
  const finals = blocks.filter((b) => /"stage"\s*:\s*"final"/.test(b))
  const nonDraft = blocks.filter((b) => !/"stage"\s*:\s*"draft"/.test(b))
  const candidates = [...finals, ...nonDraft.slice().reverse()]
  if (!blocks.length) candidates.push(text)
  for (const candidate of candidates) {
    const s = candidate.indexOf('{')
    const e = candidate.lastIndexOf('}')
    if (s === -1 || e === -1 || e <= s) continue
    try {
      return JSON.parse(candidate.slice(s, e + 1))
    } catch {
      /* 试下一个候选 */
    }
  }
  return null
}

/** v5 解析: compact 文本里抽 simple + usedEntries (complex v5 不产出) */
function parseReviewOutput(stdout) {
  const json = extractJsonBlock(stdout)
  if (!json) return { simple: [], usedEntries: [] }
  const simple = Array.isArray(json.simple)
    ? json.simple
        .filter((e) => e && typeof e.text === 'string' && e.text.trim())
        .map((e) => ({
          scope: 'project',
          suggestGlobal: e.suggestGlobal === true || e.scope === 'global',
          text: e.text.trim(),
        }))
    : []
  const usedEntries = Array.isArray(json.usedEntries)
    ? json.usedEntries
        .filter((e) => typeof e === 'string' && e.trim())
        .map((e) => stripEntryStamp(e).slice(0, 10))
        .filter((e) => e.length >= 3)
    : []
  return { simple, usedEntries }
}

/**
 * v5 compact 提取指令 (追加到 opencode 给 compact 模型看的 messages 末尾)。
 * opencode 之后会再追加 summary prompt, 模型一次性输出 预演块(draft) + summary + 定稿块(final)。
 *
 * 设计要点:
 *   - 不要求 read 工具 (compact 进程内调用, 没工具; 改由 plugin 端
 *     `writeSimpleEntries` 的 `existing.includes(text)` 兜底去重)
 *   - KV cache: 指令固定文本在前缀外追加, 不破坏 transcript 的 KV cache 复用
 *     (compact 的 transcript 来自项目主会话, 与插件无关; 我们追加的是固定段)
 *
 * v5.10.0 加了"素材边界"和"已有条目黑名单":
 *   病根 = opencode 把全局+项目 AGENTS.md 全文注入 system prompt → 模型写摘要时把里面的规则
 *   抄进摘要的 Requirements 段 → 提取环节把 Requirements 当对话素材 → 写回 AGENTS.md → 闭环。
 *   实测 (2026-11-16/17, spec-dialog 会话): 4 条候选逐字来自项目 AGENTS.md 第 8/16/17/18/21 条。
 *   修法 = ① 明确"只有用户这次实际说的话是素材"; ② 把已有条目原文列成黑名单, 模型能逐条对照。
 *
 * v5.11.0 判据改三行式 (T0/T1/T2 分级不动, 不新增 T 级):
 *   ① "以后该怎么做" → 可存, 但只对当前任务有效的不存 (适用范围筛: 换个完全不同的任务就不成立 → 丢);
 *   ② "该做成什么样" → 不可存; ③ 长效定义 (用户是谁/项目干什么/长期前提) → 可存, 只记用户原话。
 */
function extractionInstructionForCompact(projectOverview = '', entryCount = 0, existing = { project: [], global: [] }) {
  // 黑名单: 每个来源最多列 MAX_BLACKLIST_LINES 行 (超出只报条数; 插件侧 near-dup 仍兜底全量)
  const blacklist = []
  const addList = (label, list) => {
    const arr = Array.isArray(list) ? list.filter(Boolean) : []
    if (!arr.length) return
    blacklist.push(label + '：')
    for (const t of arr.slice(0, MAX_BLACKLIST_LINES)) blacklist.push('- ' + t)
    if (arr.length > MAX_BLACKLIST_LINES) {
      blacklist.push(`（还有 ${arr.length - MAX_BLACKLIST_LINES} 条，同样不许再写）`)
    }
  }
  addList('项目 AGENTS.md 已有条目', existing.project)
  addList('全局 AGENTS.md 已有条目', existing.global)

  const text =
    '【附加任务 · 必须完成 · 不可省略】你要输出两段 fenced ```json 代码块：\n' +
    '① 预演版：放在对话摘要的最前面（此刻你还没写摘要，判断依据只能是原始对话）。\n' +
    '② 定稿版：放在对话摘要的最后面（写完摘要后，用摘要做重合度检查、修正后的最终名单）。\n' +
    '两个块都必须有，且都带 "stage" 字段：预演版 "stage":"draft"，定稿版 "stage":"final"。\n' +
    '\n' +
    '⚠️ 严禁：\n' +
    '· 省略任一个 JSON 块 / 用 "无内容" 一句带过 / 把 JSON 塞进摘要正文段落里\n' +
    '· 只输出 ```json``` 空骨架（必须填入完整 JSON 对象，空也要写 {"stage":"final","simple":[],"usedEntries":[]}）\n' +
    '· JSON 块里夹带 markdown 解释文字或额外标题（块内只允许纯 JSON 对象）\n' +
    '· 定稿版照抄预演版（定稿版必须与预演版不同：一条都不用删就写 "simple":[]）\n' +
    '\n' +
    '格式（外层 ```json 包裹，不要 markdown 多余文本）：\n' +
    '{"stage":"draft","simple":[{"level":"T0","scope":"project","text":"...","suggestGlobal":false}],"usedEntries":["..."]}\n' +
    '{"stage":"final","simple":[{"level":"T0","scope":"project","text":"...","suggestGlobal":false}],"usedEntries":["..."]}\n' +
    '\n' +
    '素材边界（决定哪些能提、哪些不能提，先看这段）：\n' +
    '· 候选只能来自**本次对话里用户实际说的话**（当前上下文里可见的用户消息中，用户提的要求、偏好、纠正、批评）。\n' +
    '· AGENTS.md（全局或项目）里的条目、系统提示词与身份说明、MCP/工具说明、之前轮次的摘要正文 —— 这些**不是素材**：\n' +
    '  它们是"背景和规则"，不是"用户这次说的话"；从它们里提取 = 自己抄自己，不许做。\n' +
    '· 黑名单（下面这些已经记过了，一律不许再写，换个说法也不许）：\n' +
    (blacklist.length ? blacklist.join('\n') + '\n' : '（暂无）\n') +
    '\n' +
    '要什么（最多 ' + SIMPLE_MAX_PER_BATCH + ' 条，级别从高到低）：\n' +
    'T0 用户对你做事方式的普适约束：偏好 / 规范 / 红线，尤其是他反复强调的同一件事\n' +
    'T1 用户对你「工作习惯」的长期评价（不是这一次做得好不好）\n' +
    'T2 你自己跨任务重复犯且造成实际损失的错（不是同一处改两遍）\n' +
    '\n' +
    '两阶段：\n' +
    '· 预演版（开头）：按下面的标准提名候选。此时还没写摘要，判断依据只能是原始对话。\n' +
    '· 定稿版（结尾）：摘要写完后回头看摘要正文 —— 候选条目跟摘要里 **Objective / Decisions / Work State** 里写的**任务事实**说的是同一件事（换了说法也算 —— 摘要会写"心跳改成 60 秒"，就别再写"用户嫌 3 秒太快、2 分钟太慢"）→ 工作内容，丢弃，不许写成经验；从预演版里删掉它，只保留其余条目写进定稿版。\n' +
    '  注意：Requirements 段列的是**用户这次提的要求**（也可能混着被抄进去的既有规则），命中它**不算**工作内容 —— 那是素材，不是本次做了什么。\n' +
    '唯一判据：这条讲的是哪一类？\n' +
    '· 「你（agent）以后该怎么做」→ 可存；但只对当前任务有效的不存（换个完全不同的任务就不成立），对未来所有类似任务都成立的才存\n' +
    '· 「这件事该做成什么样」→ 不可存：需求、领域/数据/接口规则、参数取值、方案选型、这次的对错、用户这次的夸奖或纠正\n' +
    '· 「用户是谁 / 这个项目是干什么 / 长期成立的前提」→ 可存（长效定义；只记用户原话说过的，不许自己推断）\n' +
    '拿不准 → 不存；宁可不存，也不要存错。AGENTS.md 里已有的（措辞不同也算）也不存。\n' +
    '\n' +
    '其他：\n' +
    '1. 单条 ≤' + SIMPLE_MAX_WORDS + ' 词（汉字按字算，英文按单词算，一个标识符算 1 词），≤' + SIMPLE_MAX_CHARS_HARD + ' 字符\n' +
    '2. scope 一律 project；suggestGlobal=true 仅当「跨项目通用偏好」或「工具链通用坑」\n' +
    '3. usedEntries: 本对话明显应用过的已有项目经验条目的前 10 字符（插件侧按项目 AGENTS.md 去重时使用）\n' +
    '4. 没有够格的条目就写 {"stage":"final","simple":[],"usedEntries":[]}（空数组是正常结果，不要凑数）\n' +
    '5. 当前项目概述：' + (projectOverview || '(无)') + '\n' +
    '6. 项目 AGENTS.md 现有自有条目数：' + entryCount + '（已有条目见上方黑名单，一律不许再写）\n' +
    '\n' +
    '输出顺序：预演版 ```json``` 块（"stage":"draft"）→ 摘要正文 → 定稿版 ```json``` 块（"stage":"final"）。两个块都必须存在、必须填满。'
  return {
    role: 'user',
    content: [{ type: 'text', text, synthetic: true }],
  }
}

// ── OCM HTTP (复杂经验, v5 不调用, 保留 exports 给将来/测试用) ───────────────
const OCM_API_BASE = (process.env.EXP_OCM_API_BASE || 'http://127.0.0.1:7333').replace(/\/+$/, '')
const OCM_TIMEOUT_MS = 8000

async function ocmFetch(path, { method = 'GET', body, fetchImpl } = {}) {
  const f = fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  if (!f) return { ok: false, status: 0, error: 'no-fetch', data: null }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), OCM_TIMEOUT_MS)
  try {
    const res = await f(`${OCM_API_BASE}${path}`, {
      method,
      signal: ctrl.signal,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = null }
    return { ok: res.ok, status: res.status, data, error: null }
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message ?? error), data: null }
  } finally {
    clearTimeout(timer)
  }
}

async function storeComplexExperience(entry, { projectId, fetchImpl } = {}) {
  const scope = entry.scope === 'global' ? 'global' : 'project'
  const body = {
    title: String(entry.title || ''),
    description: String(entry.description || ''),
    content: String(entry.content || ''),
    scope,
    type: entry.type || 'dev',
    ...(scope !== 'global' && projectId ? { projectHash: projectId } : {}),
  }
  if (entry.triggers !== undefined) {
    body.triggers = typeof entry.triggers === 'string' ? entry.triggers : JSON.stringify(entry.triggers)
  }
  const res = await ocmFetch('/experiences', { method: 'POST', body, fetchImpl })
  if (res.ok && res.data?.success) {
    debugLog(`EXP_COMPLEX_STORED id=${res.data.id} title="${body.title}" scope=${scope}`)
    return { success: true, id: res.data.id }
  }
  const reason = res.data?.error || res.data?.message || res.error || `http-${res.status}`
  debugLog(`EXP_COMPLEX_FAIL title="${body.title}" status=${res.status} reason=${reason}`)
  return { success: false, reason }
}

async function queryExperiences({ scope = 'all', type = 'all', topK = 100, projectId, fetchImpl } = {}) {
  const params = new URLSearchParams({ scope: String(scope), type: String(type), topK: String(topK) })
  if (projectId) params.set('projectHash', projectId)
  const res = await ocmFetch(`/experiences?${params.toString()}`, { fetchImpl })
  if (res.ok && res.data?.success) {
    return { success: true, experiences: Array.isArray(res.data.experiences) ? res.data.experiences : [] }
  }
  const reason = res.data?.error || res.data?.message || res.error || `http-${res.status}`
  return { success: false, experiences: [], reason }
}

/**
 * 经验回顾器实例: 每项目一个, 同项目多会话共享。
 * v5: 不再触发 / 不再 spawn, 只在 compact.ended 时被动处理。
 */
function createExperienceReviewer(deps) {
  const {
    maxMdBytes = MAX_MD_BYTES,
    now = Date.now,
    log = debugLog,
    directory = '',
    globalAgentsPath = join(homedir(), '.config', 'opencode', 'AGENTS.md'),
    read = readFileSync,
    write = writeFileSync,
    exists = existsSync,
    mkdir = mkdirSync,
  } = deps ?? {}

  function isDisabled() {
    try {
      const configFile = join(directory, '.experience-reviewer', 'config.json')
      if (!exists(configFile)) return false
      const cfg = JSON.parse(read(configFile, 'utf8'))
      return cfg && typeof cfg === 'object' && cfg.enabled === false
    } catch {
      return false // 配置损坏 → 视为开启 (不误伤)
    }
  }

  function cursorPath() {
    return join(directory, CURSOR_FILE)
  }

  function readCursorLocal(cursorPathArg = cursorPath()) {
    try {
      if (!exists(cursorPathArg)) return null
      const parsed = JSON.parse(read(cursorPathArg, 'utf8'))
      if (parsed && typeof parsed === 'object') return parsed
      return null
    } catch {
      return null
    }
  }

  function writeCursorLocal(cursorPathArg, cursor) {
    try {
      mkdir(join(cursorPathArg, '..'), { recursive: true })
      write(cursorPathArg, JSON.stringify(cursor, null, 2) + '\n', 'utf8')
    } catch (error) {
      log(`CURSOR_WRITE_FAIL path=${cursorPathArg} error=${String(error)}`)
    }
  }

  function readProjectOverview() {
    const mdPath = join(directory, 'AGENTS.md')
    try {
      if (!exists(mdPath)) return ''
      const line = read(mdPath, 'utf8')
        .split('\n')
        .slice(0, 50)
        .find((l) => l.includes(OVERVIEW_MARKER))
      if (!line) return ''
      return line.slice(OVERVIEW_MARKER.length).trim()
    } catch {
      return ''
    }
  }

  function countMdEntriesSafe() {
    try {
      const mdPath = join(directory, 'AGENTS.md')
      return exists(mdPath) ? countMdEntries(read(mdPath, 'utf8')) : 0
    } catch {
      return 0
    }
  }

  function readMdSafe() {
    try {
      const p = join(directory, 'AGENTS.md')
      return exists(p) ? read(p, 'utf8') : ''
    } catch {
      return ''
    }
  }

  /** 读某个 AGENTS.md 里的条目正文 (给提示词黑名单用) */
  function readMdEntryTextsSafe(path) {
    try {
      return exists(path) ? extractMdEntryTexts(read(path, 'utf8')) : []
    } catch {
      return []
    }
  }

  /**
   * v5 主入口: 处理一次 session.compaction.ended 事件。
   * 解析 event.data.text → writeSimpleEntries → refreshUsageStamps → cursor 推进。
   * @returns {{ok:boolean, reason?:string, simple?:Array, usedEntries?:Array}}
   */
  function handleCompactionEnded({ event } = {}) {
    if (!directory) {
      log(`COMPACTION_SKIP reason=no-directory`)
      return { ok: false, reason: 'no-directory' }
    }
    if (isDisabled()) {
      log(`COMPACTION_SKIP reason=disabled-by-config`)
      return { ok: false, reason: 'disabled' }
    }
    const sessionID = event?.data?.sessionID
    const text = typeof event?.data?.text === 'string' ? event.data.text : ''
    if (!text.trim()) {
      log(`COMPACTION_SKIP reason=empty-text sid=${sessionID ?? '-'}`)
      return { ok: false, reason: 'empty-text' }
    }

    // cursor 去重: 同 event.id 不重复处理 (auto + manual compact 都走同一路径)
    const cur = readCursorLocal(cursorPath()) ?? {}
    const eventID = typeof event?.id === 'string' ? event.id : null
    if (eventID && cur.lastCompactionEventID === eventID) {
      log(`COMPACTION_SKIP reason=duplicate-event sid=${sessionID ?? '-'} event=${eventID}`)
      return { ok: false, reason: 'duplicate' }
    }

    const { simple, usedEntries } = parseReviewOutput(text)
    log(
      `COMPACTION_REVIEW sid=${sessionID ?? '-'} textLen=${text.length} ` +
        `simple=${simple.length} used=${usedEntries.length} reason=${event?.data?.reason ?? '-'}`
    )

    const before = readMdSafe()
    const simpleWrote = simple.length ? writeSimpleEntries(simple) : 0
    if (usedEntries.length) refreshUsageStamps(usedEntries)
    const after = readMdSafe()
    const wrote = before !== after

    writeCursorLocal(cursorPath(), {
      ...cur,
      lastCompactionEventID: eventID,
      lastCompactionAt: new Date(now()).toISOString(),
      ...(wrote ? { lastWriteAt: new Date(now()).toISOString() } : {}),
    })

    log(
      `COMPACTION_DONE sid=${sessionID ?? '-'} event=${eventID ?? '-'} ` +
        `simple=${simple.length} simpleWrote=${simpleWrote} ` +
        `cap=${SIMPLE_MAX_PER_BATCH} usedWrote=${usedEntries.length} wroteFile=${wrote}`
    )
    return { ok: true, simple, usedEntries }
  }

  /**
   * v5 hook 注入构造: opencode 在 compact 调模型前触发 session.compaction hook,
   * 我们返回把 extraction 指令追加到末尾的新 messages 数组。
   * 返回 null / undefined = opencode 用原 messages 继续 (无副作用)。
   */
  function buildCompactionInjection() {
    if (!directory) return null
    if (isDisabled()) return null
    const overview = readProjectOverview()
    const entryCount = countMdEntriesSafe()
    // v5.10.0: 已有条目原文进提示词 (项目 + 全局) —— 模型能逐条对照, 不再重复提名
    const projectEntries = readMdEntryTextsSafe(join(directory, 'AGENTS.md'))
    const globalEntries = readMdEntryTextsSafe(globalAgentsPath)
    return extractionInstructionForCompact(overview, entryCount, {
      project: projectEntries,
      global: globalEntries,
    })
  }

  // ── AGENTS.md 写入 (v5 主落点) ──
  /**
   * 准入门槛 (按顺序执行, 详见 README「准入门槛」):
   *   1. 长度护栏   : ≤45 词 且 ≤160 字符 (单条)
   *   2. 纯代码兜底 : 整条就是一段代码 → 拒
   *   3. 近重复     : 2-gram Jaccard ≥0.55 与已有条目/本批已选重复 → 拒
   *   4. 用户信号优先: 同额度下, 带用户明确表达的条目排前面 (排序, 不硬排)
   *   5. 每批条数上限: 最多写 SIMPLE_MAX_PER_BATCH 条 (默认 2)
   *
   * v5.6 取向: 宁缺毋滥, 只留「用户对你做事方式的普适约束 / 用户的批评褒奖 / agent 重复犯的错」;
   * 一切"本次工作内容"(实现细节 / 变更日志 / 调试过程 / 具体取值选型 / 技术事实) 一律不进。
   * v5.6.1 补一层判据: 约束对象是「你(agent)」还是「你正在开发的产品」—— 后者是任务与验收标准,
   * 做完即结束、规则已由代码承载, 不再需要 AGENTS.md 记它(例: "把规则写进 MCP""改成扫盘不查索引")。
   * v5.7.0 判据改成"对照自己刚写的摘要": 摘要 = 本次任务的内容, 候选条目跟摘要说的是同一件事
   * (换了说法也算) → 工作内容, 丢弃。不用问模型"以后还用得上吗"(它一律答"会")—— 参照物是它自己写的摘要。
   */
  function writeSimpleEntries(entries) {
    if (!entries.length) return
    const path = join(directory, 'AGENTS.md')
    let existing = ''
    try {
      existing = exists(path) ? read(path, 'utf8') : ''
    } catch (error) {
      log(`MD_READ_FAIL path=${path} error=${String(error)}`)
      return
    }

    // 近重复种子 = 已有 AGENTS.md 里的每条经验 (剥掉标记与日期戳后比对)
    const seedGrams = []
    for (const line of existing.split('\n')) {
      if (!line.trim().startsWith('- ')) continue
      const body = stripEntryStamp(line)
      if (body.length >= 3) seedGrams.push(bigrams(body))
    }

    // 门槛 1~3: 逐条过滤
    const candidates = []
    for (const e of entries) {
      const text = e?.text
      if (!text) continue
      const words = wordCount(text)
      if (words > SIMPLE_MAX_WORDS || text.length > SIMPLE_MAX_CHARS_HARD) {
        log(
          `MD_TOO_LONG words=${words} max=${SIMPLE_MAX_WORDS} chars=${text.length} ` +
            `maxChars=${SIMPLE_MAX_CHARS_HARD} skipped="${text.slice(0, 30)}…"`
        )
        continue
      }
      if (looksLikeCode(text)) {
        log(`MD_CODE_SKIP skipped="${text.slice(0, 30)}…"`)
        continue
      }
      if (isNearDuplicate(text, seedGrams)) {
        log(`MD_NEAR_DUP skipped="${text.slice(0, 30)}…"`)
        continue
      }
      candidates.push(e)
    }

    // 门槛 4: 用户信号优先 (稳定排序, 同类保持原顺序)
    candidates.sort((a, b) => Number(hasUserSignal(b?.text)) - Number(hasUserSignal(a?.text)))

    // 门槛 5: 每批条数上限 (写满即停; MD_FULL 的条目不占额度)
    let written = 0
    let added = ''
    for (const e of candidates) {
      if (written >= SIMPLE_MAX_PER_BATCH) {
        log(
          `MD_BATCH_CAP cap=${SIMPLE_MAX_PER_BATCH} skipped="${String(e?.text).slice(0, 30)}…"`
        )
        break
      }
      const text = e.text
      if (existing.includes(text) || added.includes(text)) continue // 去重 (原文)
      const stamp = `[${dateStamp(now())}] `
      const line = `- ${e.suggestGlobal ? `${SUGGEST_GLOBAL_MARKER}${stamp}${text}` : `${stamp}${text}`}`
      if ((existing + added + line).length > maxMdBytes) {
        log(`MD_FULL maxBytes=${maxMdBytes} skipped="${text}"`)
        continue
      }
      added += line + '\n'
      written += 1
    }
    if (!added) {
      log(`MD_NOOP entries=${entries.length} reason=all-duplicate-or-full`)
      return 0
    }
    try {
      const sep = existing && !existing.endsWith('\n') ? '\n' : ''
      write(path, existing + sep + added, 'utf8')
      log(
        `MD_WRITE path=${path} newEntries=${written} cap=${SIMPLE_MAX_PER_BATCH} ` +
          `bytes=${(existing + sep + added).length}`
      )
      return written
    } catch (error) {
      log(`MD_WRITE_FAIL path=${path} error=${String(error)}`)
      return 0
    }
  }

  /**
   * 用后刷新: 已存过的条目若本对话应用过, 把日期戳刷新到当天。
   * 仅改时间戳不动内容; 结果超 maxMdBytes 则跳过写盘。
   */
  function refreshUsageStamps(fragments) {
    if (!Array.isArray(fragments) || !fragments.length) return 0
    const cleaned = fragments
      .map((f) => stripEntryStamp(f).trim())
      .filter((f) => f.length >= 3)
    if (!cleaned.length) return 0
    const path = join(directory, 'AGENTS.md')
    let content = ''
    try {
      content = exists(path) ? read(path, 'utf8') : ''
    } catch (error) {
      log(`STAMP_READ_FAIL path=${path} error=${String(error)}`)
      return 0
    }
    const stamp = `[${dateStamp(now())}]`
    let updated = 0
    const lines = content.split('\n').map((line) => {
      if (!line.trim().startsWith('- ')) return line
      const body = stripEntryStamp(line)
      if (!body || !cleaned.some((f) => body.includes(f))) return line
      const next = stampEntryLine(line, stamp)
      if (next !== line) updated++
      return next
    })
    if (!updated) {
      log(`MD_STAMP_REFRESH updated=0 fragments=${cleaned.length}`)
      return 0
    }
    const nextContent = lines.join('\n')
    if (nextContent.length > maxMdBytes) {
      log(`MD_STAMP_REFRESH_SKIP reason=md-full len=${nextContent.length} max=${maxMdBytes}`)
      return 0
    }
    try {
      write(path, nextContent, 'utf8')
      log(`MD_STAMP_REFRESH updated=${updated}`)
      return updated
    } catch (error) {
      log(`STAMP_WRITE_FAIL path=${path} error=${String(error)}`)
      return 0
    }
  }

  // ── 项目级 4 项提醒 (context hook 触发, 与 compact 流程正交) ──
  function ensureOverviewReminder({ messages = [] } = {}) {
    if (isDisabled()) return
    const cursor = readCursorLocal(cursorPath()) ?? {}
    if (cursor.hasOverview) return
    const mdPath = join(directory, 'AGENTS.md')
    let head = ''
    try {
      head = exists(mdPath) ? read(mdPath, 'utf8') : ''
    } catch (error) {
      log(`OVERVIEW_READ_FAIL path=${mdPath} error=${String(error)}`)
      return
    }
    const hasOverview = head
      .split('\n')
      .slice(0, 50)
      .some((line) => line.includes(OVERVIEW_MARKER))
    if (hasOverview) {
      if (!cursor.hasOverview) {
        writeCursorLocal(cursorPath(), { ...cursor, hasOverview: true })
        log(`OVERVIEW_OK hasOverview=true`)
      }
      return
    }
    const lastUser = [...messages]
      .reverse()
      .find((m) => messageRoleOf(m) === 'user' && messagePartsOf(m))
    if (!lastUser) return
    if (messages[messages.length - 1] !== lastUser) return
    appendSyntheticText(lastUser, `\n\n${OVERVIEW_REMINDER}`)
    log(`OVERVIEW_REMINDER injected (recurring until written)`)
  }

  function ensureSuggestGlobalReminder({ messages = [] } = {}) {
    if (isDisabled()) return
    const mdPath = join(directory, 'AGENTS.md')
    let content = ''
    try {
      content = exists(mdPath) ? read(mdPath, 'utf8') : ''
    } catch (error) {
      log(`SUGGEST_GLOBAL_READ_FAIL path=${mdPath} error=${String(error)}`)
      return
    }
    const count = content
      .split('\n')
      .filter((line) => line.trim().startsWith('- ' + SUGGEST_GLOBAL_MARKER)).length
    const cursor = readCursorLocal(cursorPath()) ?? {}
    const lastCount = cursor.suggestGlobalPromptedCount ?? 0
    if (count < lastCount) {
      writeCursorLocal(cursorPath(), { ...cursor, suggestGlobalPromptedCount: count })
      return
    }
    if (count === 0) return
    if (count === lastCount) return
    const lastUser = [...messages]
      .reverse()
      .find((m) => messageRoleOf(m) === 'user' && messagePartsOf(m))
    if (!lastUser) return
    if (messages[messages.length - 1] !== lastUser) return
    const reminder =
      `【必须执行】项目 AGENTS.md 中有 ${count} 条以 \`[建议全局] \` 开头的经验。` +
      `请逐条当面向用户询问是否升级为全局经验: 用户同意 → 移动到全局 AGENTS.md; 不同意 → 删除 \`[建议全局] \` 前缀。` +
      `不得跳过、不得推迟, 处理完所有条目才算满足要求。`
    appendSyntheticText(lastUser, `\n\n${reminder}`)
    writeCursorLocal(cursorPath(), { ...cursor, suggestGlobalPromptedCount: count })
    log(`SUGGEST_GLOBAL_REMINDER injected count=${count}`)
  }

  function ensureRecycleReminder({ messages = [] } = {}) {
    if (isDisabled()) return
    const mdPath = join(directory, 'AGENTS.md')
    let content = ''
    try {
      content = exists(mdPath) ? read(mdPath, 'utf8') : ''
    } catch (error) {
      log(`RECYCLE_READ_FAIL path=${mdPath} error=${String(error)}`)
      return
    }
    const count = countMdEntries(content)
    if (count < RECYCLE_THRESHOLD) return
    const lastUser = [...messages]
      .reverse()
      .find((m) => messageRoleOf(m) === 'user' && messagePartsOf(m))
    if (!lastUser) return
    if (messages[messages.length - 1] !== lastUser) return
    const target = recycleTargetCount()
    const projectName = directory.split(/[\\/]/).filter(Boolean).pop() ?? '未知项目'
    const reminder =
      `【${projectName}】AGENTS.md 自有经验条目已达 ${count} 条, 目标压到 ${target} 条以内。\n` +
      `你自处理即可, 不必逐条展开处理过程——可在任务间隙按以下标准顺手处理:\n` +
      `唯一判据(与写入侧同一把尺子): 这条讲的是哪一类?\n` +
      `· 「你(agent)以后该怎么做」→ 留; 但只对当前任务有效的不留(换个完全不同的任务就不成立 → 删)\n` +
      `· 「这件事该做成什么样」→ 一律删: 需求、领域/数据/接口规则、参数取值、方案选型、这次的对错、用户这次的夸奖或纠正; 本次会话做过/讨论过/总结出来的具体内容(换了说法也算) —— 换个任务就作废的, 与项目概述重叠的也算\n` +
      `· 「用户是谁 / 这个项目是干什么 / 长期成立的前提」→ 留(长效定义; 与项目概述重复的删掉)\n` +
      `只有这几类才留: 用户对你做事方式的普适约束(尤其反复强调的); 用户对你工作习惯的长期评价; agent 跨任务重复犯且造成实际损失的错; 长效定义\n` +
      `同义重复(说的是同一件事, 措辞不同也算同义)只留一条; 长期未用(时间戳久未刷新, 或无时间戳且创建已久)的优先审查删除, 拿不准的保留。\n` +
      `只处理本项目自己写的条目, 不要动 <!-- XXX:START/END --> 这类外部注入块。\n` +
      `不挤占主任务输出带宽, 不必立刻处理。`
    appendSyntheticText(lastUser, `\n\n${reminder}`)
    log(`RECYCLE_REMINDER injected count=${count}`)
  }

  function ensureGlobalRuleSync({ messages = [] } = {}) {
    if (isDisabled()) return
    const globalMd = globalAgentsPath
    let content = ''
    try {
      content = exists(globalMd) ? read(globalMd, 'utf8') : ''
    } catch (error) {
      log(`GLOBAL_RULE_READ_FAIL path=${globalMd} error=${String(error)}`)
      return
    }
    if (content.includes(SUGGEST_GLOBAL_RULE_KEY)) return // 已有规则句, 不管
    try {
      const sep = content && !content.endsWith('\n') ? '\n' : ''
      write(globalMd, content + sep + SUGGEST_GLOBAL_RULE + '\n', 'utf8')
      log(`GLOBAL_RULE_WRITE path=${globalMd}`)
    } catch (error) {
      log(`GLOBAL_RULE_WRITE_FAIL path=${globalMd} error=${String(error)}`)
    }
  }

  return {
    handleCompactionEnded,
    buildCompactionInjection,
    writeSimpleEntries,
    refreshUsageStamps,
    ensureOverviewReminder,
    ensureSuggestGlobalReminder,
    ensureRecycleReminder,
    ensureGlobalRuleSync,
    readCursor: readCursorLocal,
    writeCursor: writeCursorLocal,
    isDisabled,
    parseReviewOutput,
    extractionInstructionForCompact,
  }
}

// ── 插件入口 (v5: opencode 2.x) ──
const plugin = {
  id: 'opencode-experience-reviewer',
  setup: async (ctx) => {
    debugLog(
      `setup() STARTED ${MARKER} v5.11.0(scope+definition) maxMdBytes=${MAX_MD_BYTES} maxPerBatch=${SIMPLE_MAX_PER_BATCH} enabled=${ENABLED}`
    )
    if (!ENABLED) {
      debugLog('setup() DISABLED (ENABLED=false)')
      return () => {}
    }

    /** sessionID → {directory, title} (opencode.db 反查, 缓存) */
    const sessionMeta = new Map()
    /** directory → reviewer 实例 (同项目多会话共享) */
    const reviewers = new Map()

    function metaFor(sessionID) {
      if (!sessionID) return null
      if (sessionMeta.has(sessionID)) return sessionMeta.get(sessionID)
      let meta = null
      try {
        const db = openSqlite(openCodeDbPath(), { readOnly: true })
        try {
          const row = db.prepare(`SELECT directory, title FROM session_v2 WHERE id = ?`).get(sessionID)
          if (row?.directory) meta = { directory: row.directory, title: row.title ?? null }
        } finally {
          db.close()
        }
      } catch (error) {
        debugLog(`V2_META_FAIL sid=${sessionID} error=${String(error)}`)
      }
      if (!meta) debugLog(`V2_META_MISS sid=${sessionID}`)
      else debugLog(`V2_META sid=${sessionID} dir=${meta.directory} title=${meta.title ?? '-'}`)
      sessionMeta.set(sessionID, meta)
      return meta
    }

    function reviewerFor(directory) {
      const cached = reviewers.get(directory)
      if (cached) return cached
      const omoDir = join(directory, '.experience-reviewer')
      try {
        mkdirSync(omoDir, { recursive: true })
        debugLog(`ERO_DIR_READY path=${omoDir}`)
      } catch (error) {
        debugLog(`ERO_DIR_FAIL path=${omoDir} error=${String(error)}`)
      }
      const reviewer = createExperienceReviewer({ directory })
      reviewers.set(directory, reviewer)
      return reviewer
    }

    // ── hook 1: context (项目级 4 项提醒) ──
    ctx.session.hook('context', (event) => {
      try {
        const messages = event?.messages
        if (!Array.isArray(messages) || messages.length === 0) return
        const meta = metaFor(event?.sessionID)
        if (!meta?.directory) return
        const reviewer = reviewerFor(meta.directory)
        reviewer.ensureOverviewReminder({ messages })
        reviewer.ensureSuggestGlobalReminder({ messages })
        reviewer.ensureRecycleReminder({ messages })
        reviewer.ensureGlobalRuleSync({ messages })
      } catch (error) {
        debugLog(`V2_CONTEXT_HOOK_FAIL ${String(error)}`)
      }
    })

    // ── hook 2: compaction (注入提取指令, V2 范式: mutate event) ──
    // V1 写法 (return { messages: [...] }) 在 V2 SDK 下被忽略 —— V2 callback
    // 只接受 mutate event 自身. event.messages 是 SDK 提供的 transcript 引用,
    // push 进去即 SDK 采纳. 若 event.messages 不是数组 (V2 SDK 偶发),
    // 打 COMPACTION_NO_MUTABLE_MESSAGES 告警但不抛错.
    ctx.session.hook('compaction', (event) => {
      try {
        const meta = metaFor(event?.sessionID)
        if (!meta?.directory) return // 不返回 = opencode 用原 messages 继续
        const reviewer = reviewerFor(meta.directory)
        const injection = reviewer.buildCompactionInjection()
        if (!injection) return
        if (!Array.isArray(event?.messages)) {
          debugLog(
            `COMPACTION_NO_MUTABLE_MESSAGES sid=${event?.sessionID ?? '-'} ` +
              `keys=${Object.keys(event || {}).join(',')}`
          )
          return
        }
        const before = event.messages.length
        event.messages.push(injection)
        debugLog(
          `COMPACTION_INJECT_V2 sid=${event?.sessionID ?? '-'} before=${before} after=${event.messages.length}`
        )
      } catch (error) {
        debugLog(`COMPACTION_HOOK_FAIL_V2 ${String(error)}`)
      }
    })

    // ── event: 订阅 session.compaction.ended / .failed ──
    try {
      const stream = ctx.event.subscribe()
      ;(async () => {
        try {
          for await (const evt of stream) {
            if (!evt || typeof evt !== 'object') continue
            if (evt.type === 'session.compaction.ended') {
              try {
                const meta = metaFor(evt.data?.sessionID)
                if (!meta?.directory) {
                  debugLog(`COMPACTION_NO_DIR sid=${evt.data?.sessionID ?? '-'}`)
                  continue
                }
                const reviewer = reviewerFor(meta.directory)
                reviewer.handleCompactionEnded({ event: evt })
              } catch (error) {
                debugLog(`COMPACTION_ENDED_HANDLER_FAIL ${String(error)}`)
              }
            } else if (evt.type === 'session.compaction.failed') {
              debugLog(
                `COMPACTION_FAILED sid=${evt.data?.sessionID ?? '-'} ` +
                  `error="${evt.data?.error?.message ?? '-'}"`
              )
            }
          }
        } catch (error) {
          debugLog(`EVENT_STREAM_BROKEN ${String(error)}`)
        }
      })()
    } catch (error) {
      debugLog(`EVENT_SUBSCRIBE_FAIL ${String(error)}`)
    }

    return () => {}
  },
}

export default plugin
export {
  createExperienceReviewer,
  parseReviewOutput,
  extractJsonBlock,
  extractionInstructionForCompact,
  projectIdFromCwd,
  storeComplexExperience,
  queryExperiences,
  // 基础工具 (测试 & 后续使用)
  countMdEntries,
  extractMdEntryTexts,
  dateStamp,
  stripEntryStamp,
  stampEntryLine,
  normalizeProjectDir,
  wordCount,
  bigrams,
  isNearDuplicate,
  hasUserSignal,
  looksLikeCode,
}
