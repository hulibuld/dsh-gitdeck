import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep, resolve, isAbsolute } from 'node:path'

// 单次发布上限。
//
// 三个数和 GitHub 的写入额度已经无关了——内容直接内联进 tree 条目之后，一次发布
// 无论多少文件都只发 3 个写请求（tree / commit / refs）。这几个数现在守的是另外
// 三件事：单文件会不会撑爆请求体、总量会不会让一次请求跑太久、以及大仓库会不会
// 让 GitHub 侧处理超时。
//
// MAX_FILES 仍然保留一个数：它不是限流，是「一次发布别久到用户以为卡死」的实用
// 上限。2000 个平均 100 字节的文本文件大约 200KB，一次请求就发完了，秒级完成。
const MAX_FILES = 2000
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 40 * 1024 * 1024
// 单个 tree 请求体的字节上限。
//
// 官方没给这个数字。实测约 40MiB 开始出现 422「input was too large to process」，
// 取 8MiB 留足余量：base64 会把内容放大 4/3，8MiB 的原始内容约 11MiB 请求体。
const MAX_TREE_BODY_BYTES = 6 * 1024 * 1024

// 两次写请求之间的最小间隔。
//
// 内容内联之后一次发布只有 3 个写请求，这个间隔基本碰不到。留着是为了按字节切批
// 的极端情况（几百 MB 的目录要连发十几个 tree 请求）。
const WRITE_INTERVAL_MS = 1000
// 被拒后的最长等待，超过就不等了，直接报错让用户稍后重试。
const MAX_BACKOFF_MS = 60 * 1000

const SKIP_DIRS = new Set([
  // 依赖与构建产物
  'node_modules', '.git', '.dsh-gitdeck', 'dist', 'build', '.next',
  // 凭据目录
  '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.password-store',
])

/** 文件名精确匹配的黑名单。 */
const SKIP_FILES = new Set(['.netrc', '.pgpass', 'id_rsa', 'id_ed25519'])
/** 文件名前缀黑名单（.env / .env.local / .env.production 一起挡）。 */
const SKIP_FILE_PREFIXES = ['.env']
/** 后缀黑名单。 */
const SKIP_EXTS = ['.pem', '.key', '.p12']

/** 内容里出现这些片段就当成凭据，跳过并计数。 */
const SECRET_PATTERNS = [
  ['ghp_', /\bghp_[A-Za-z0-9]{20,}/],
  ['gho_', /\bgho_[A-Za-z0-9]{20,}/],
  ['ghu_', /\bghu_[A-Za-z0-9]{20,}/],
  ['ghs_', /\bghs_[A-Za-z0-9]{20,}/],
  ['github_pat_', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ['sk_live_', /\bsk_live_[A-Za-z0-9]{20,}/],
  ['AKIA', /\bAKIA[0-9A-Z]{16}\b/],
  ['私钥', /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----/],
]

const toPosix = (p) => p.split(sep).join('/')

/** 按累计字节数把文件切成若干批，保证每批 base64 后不超过预算。 */
export function chunkByBytes(files, budget) {
  const batches = []
  let current = []
  let used = 0
  for (const file of files) {
    // base64 放大 4/3，再加条目本身的字段开销，按 1.4 倍估。
    const cost = Math.ceil(file.content.length * 1.4) + file.path.length + 80
    if (current.length > 0 && used + cost > budget) {
      batches.push(current)
      current = []
      used = 0
    }
    current.push(file)
    used += cost
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/**
 * 文件数超限的报错文案。单独一个函数，让面板、工具和测试共用同一句，不三处各写。
 *
 * 三个要素缺一不可：
 *   1. 真实数字——这是用户唯一的信息来源，不报数字他不知道差 3 个还是差 1900 个；
 *   2. 上限，并说清这是插件自己的实用上限而不是 GitHub 的限制，免得他去查文档；
 *   3. 两条具体动作——排除大目录、拆子目录。已经自动跳过的目录不再建议，那是废话。
 */
export function tooManyFilesMessage(count) {
  return `这个目录有 ${count} 个文件，超过单次上限 ${MAX_FILES} 个。` +
    '把子目录单独发布，或用 .gitignore 排除不需要的部分。'
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 带分类的错误。
 *
 * 调用这个插件的主要是模型，它拿到一句话之后要决定三件事里的一件：自己改参数重试、
 * 让用户动手、还是等一会儿重试。光靠中文描述它只能猜。所以每个错误带一个 code，
 * 分工写死在 code 里：
 *
 *   BAD_ARGUMENT      模型自己能改（路径写错、参数缺）→ 改完直接重试
 *   NEEDS_USER        只能人来做（重新授权、改配置、减文件）→ 停下来告诉用户
 *   RETRY_LATER       等一会儿再来（限流、5xx、网络）→ 可重试，别急着放弃
 *   BLOCKED_BY_PARENT 被上层开关挡住（只读模式）→ 让用户去关
 */
export class PublishError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PublishError'
    this.code = code
  }
}

/** 这个文件名该不该跳过（不看内容）。 */
export function isBlockedName(name) {
  // 全部按小写比。macOS 默认大小写不敏感看不出问题，Linux 上 `ID_RSA` 能绕过精确匹配。
  const lower = name.toLowerCase()
  if (SKIP_FILES.has(lower)) return true
  if (SKIP_FILE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true
  // 公钥放行：它本来就是要公开的。
  return SKIP_EXTS.some((ext) => lower.endsWith(ext))
}

/** 这段内容里有没有看起来像凭据的东西。命中返回标签，没命中返回 null。 */
export function detectSecret(buffer) {
  // 只扫前 256KB：真正的密钥不会埋在一个巨大二进制文件的尾巴上，全量扫大文件纯属浪费。
  const text = buffer.subarray(0, 256 * 1024).toString('utf8')
  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) return label
  }
  return null
}

/**
 * 读 .gitignore，只认三条规则：精确文件名、目录前缀（结尾带 /）、`*` 通配。
 *
 * 不引现成的 ignore 包：它在 link: 安装下和 undici 一样解析不到（源码目录没有
 * node_modules），装了也白装。高级语法（`!` 反选、`**`）保守处理，宁可多传也不
 * 静默漏——漏传比多传更难发现。
 */
export function readIgnoreRules(root) {
  const file = join(root, '.gitignore')
  if (!existsSync(file)) return []
  let text
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const rules = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('!')) continue
    rules.push({
      pattern: line.replace(/^\//, '').replace(/\/$/, ''),
      dirOnly: line.endsWith('/'),
      hasWildcard: line.includes('*'),
    })
  }
  return rules
}

/**
 * 按三条规则判断相对路径是否被忽略。
 *
 * 目录规则（结尾带 `/`）管的不只是目录本身，还包括它下面的一切：`.gitignore` 里写
 * `build/`，`build/x.js` 也必须跳过。所以对每个路径都要看它的每一层父目录名。
 */
export function isIgnoredByRules(relPath, isDir, rules) {
  const segments = relPath.split('/')
  const base = segments[segments.length - 1]
  const parents = segments.slice(0, -1)
  for (const rule of rules) {
    // 目录规则只对目录生效，但父目录命中同样成立。
    if (rule.dirOnly) {
      if (isDir && matches(rule, base)) return true
      if (parents.some((seg) => matches(rule, seg))) return true
      continue
    }
    // 普通规则既比文件名，也比完整相对路径（写 `src/a.js` 时只该命中那一处）。
    if (matches(rule, base) || matches(rule, relPath)) return true
    if (parents.some((seg) => matches(rule, seg))) return true
  }
  return false
}

/** 单条规则是否命中一个名字或路径。 */
function matches(rule, value) {
  if (!rule.hasWildcard) return rule.pattern === value
  // 只支持 `*` 通配，`**` 当普通 `*` 处理（宁可少忽略、不要静默漏传）。
  const rx = new RegExp(`^${rule.pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  return rx.test(value)
}

/**
 * 递归收集目录里的文件。
 *
 * 分两段：先只 lstat 收清单并过闸门（数量、单文件大小、总体积），全部通过后才读内容。
 * 反过来的话，第 451 个文件会先被读进内存再报错。
 *
 * 符号链接一律不跟随：它会把项目目录之外的文件拉进来（实测能把 ~/.ssh/id_rsa 收进去），
 * 也会在指回项目根时造成同一批文件逐层重复收。
 *
 * @returns {{files: Array<{path: string, content: Buffer}>, skipped: {symlinks: number, names: number, secrets: number, ignored: number}}}
 */
export function walkProjectDetailed(root, options = {}) {
  const base = resolve(root)
  let rootStat
  try { rootStat = lstatSync(base) } catch { throw new PublishError('BAD_ARGUMENT', `目录打不开：${root}`) }
  if (rootStat.isSymbolicLink()) throw new PublishError('BAD_ARGUMENT', '这个路径是符号链接，请填它指向的真实目录')
  if (!rootStat.isDirectory()) throw new PublishError('BAD_ARGUMENT', `不是目录：${root}`)

  const rules = options.useGitignore === false ? [] : readIgnoreRules(base)
  const skipped = { symlinks: 0, names: 0, secrets: 0, ignored: 0 }
  const entries = []
  let total = 0

  const walk = (dir) => {
    let names
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const full = join(dir, name)
      const relPath = toPosix(relative(base, full))
      let info
      // lstat 不跟随链接，符号链接在这里现形。
      try { info = lstatSync(full) } catch { continue }

      if (info.isSymbolicLink()) { skipped.symlinks += 1; continue }
      if (info.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        if (rules.length > 0 && isIgnoredByRules(relPath, true, rules)) { skipped.ignored += 1; continue }
        walk(full)
        continue
      }
      if (!info.isFile()) continue
      if (isBlockedName(name)) { skipped.names += 1; continue }
      if (rules.length > 0 && isIgnoredByRules(relPath, false, rules)) { skipped.ignored += 1; continue }
      if (info.size > MAX_FILE_BYTES) throw new PublishError('NEEDS_USER', `单文件过大（>8MB）：${relPath}。把它移出去或放进 .gitignore 再来。`)
      total += info.size
      if (total > MAX_TOTAL_BYTES) throw new PublishError('NEEDS_USER', '项目总体积超过 20MB，先精简再上传')
      entries.push({ path: relPath, full, size: info.size })
      // 数量闸门放在读内容之前：超限时一个字节都还没读。
      if (entries.length > MAX_FILES) {
        const err = new PublishError('TOO_MANY_FILES', tooManyFilesMessage(entries.length))
        err.count = entries.length
        err.limit = MAX_FILES
        throw err
      }
    }
  }
  walk(base)

  // 闸门全过，开始读内容并扫凭据。
  const files = []
  for (const entry of entries) {
    let content
    try { content = readFileSync(entry.full) } catch { continue }
    if (detectSecret(content) !== null) { skipped.secrets += 1; continue }
    files.push({ path: entry.path, content })
  }
  return { files, skipped }
}

/** 只要文件清单的旧接口（保持返回形状）。 */
export function walkProject(root, options = {}) {
  return walkProjectDetailed(root, options).files
}

/** 把一次失败响应转成带分类的 PublishError。req 和 writeReq 共用，不两处各写一份。 */
function failureOf(res, method, path) {
  let detail = ''
  try { detail = JSON.parse(res.body)?.message ?? '' } catch { detail = res.message ?? '' }
  if (res.status === 403 || res.status === 429) {
    // 内容创建额度按账号算，网页上手动操作也算在内。等多久只能照 GitHub 给的
    // retry-after，本地记数没用（这个额度没有 header 也没有 bucket，读不出来）。
    const wait = typeof res.retryAfter === 'number'
      ? `大约 ${Math.max(1, Math.ceil(res.retryAfter / 60))} 分钟后`
      : '大约一小时后'
    const err = new PublishError(
      'RETRY_LATER',
      `GitHub 的写入额度用完了（每小时 500 次，按账号算）：${wait}再试，或者这次少传一些。`,
    )
    err.status = res.status
    err.retryAfter = typeof res.retryAfter === 'number' ? res.retryAfter : null
    return err
  }
  // 422 有两种完全不同的原因共用同一个状态码，只能靠 message 区分：
  // 请求体太大是可重试/该分批的，参数非法是调用方的错，重试一百次也一样。
  if (res.status === 422 && /too large to process|timed out/i.test(String(detail))) {
    const err = new PublishError(
      'RETRY_LATER',
      `这次提交的内容太大，GitHub 处理超时了（${detail}）。目录再拆小一点重试。`,
    )
    err.status = res.status
    return err
  }
  const err = new PublishError(
    res.status >= 500 ? 'RETRY_LATER' : 'NEEDS_USER',
    `GitHub ${method} ${path} -> ${res.status}${detail ? '：' + detail : ''}`,
  )
  err.status = res.status
  err.retryAfter = typeof res.retryAfter === 'number' ? res.retryAfter : null
  return err
}

async function req(apiFn, method, path, body, okStatuses = [200, 201]) {
  const res = await apiFn(method, path, body)
  if (!okStatuses.includes(res.status)) throw failureOf(res, method, path)
  try { return res.body ? JSON.parse(res.body) : null } catch { return null }
}

/**
 * 写请求：先按间隔节流，遇到 429 / 403 读 retry-after 退避重试一次。
 *
 * 内容内联之后一次普通发布只有 3 个写请求，节流基本碰不到。留着是为了按字节切批
 * 的极端情况——几百 MB 的目录会连发十几个 tree 请求，那是这个函数唯一发挥作用的场景。
 *
 * 退避的等待时间只认 GitHub 给的 retry-after。内容创建额度是按账号算的，包含网页上
 * 手动操作，本地记一个计数器既记不准也没法验，不如照它说的等。
 */
async function writeReq(apiFn, method, path, body, clock) {
  const wait = WRITE_INTERVAL_MS - (Date.now() - clock.last)
  if (wait > 0) await sleep(wait)
  for (let attempt = 1; attempt <= 2; attempt++) {
    clock.last = Date.now()
    const res = await apiFn(method, path, body)
    if (res.status === 200 || res.status === 201) {
      try { return res.body ? JSON.parse(res.body) : null } catch { return null }
    }
    // 429 一定是限流；403 只有在 GitHub 明说是限流时才算，权限不够的 403 重试也没用。
    const limited = res.status === 429 ||
      (res.status === 403 && (res.retryAfter !== null && res.retryAfter !== undefined ||
        /content creation|secondary rate limit|rate limit/i.test(String(res.message ?? ''))))
    if (limited && attempt === 1) {
      const raw = typeof res.retryAfter === 'number' ? res.retryAfter : 60
      const backoff = Math.min(Math.max(raw, 1) * 1000, MAX_BACKOFF_MS)
      await sleep(backoff)
      continue
    }
    throw failureOf(res, method, path)
  }
  throw new PublishError('RETRY_LATER', 'GitHub 一直限流，稍后重试')
}

/**
 * 把一个本地目录发布到 owner/repo（仓库不存在会自动建）。
 * @returns {Promise<{owner,repo,branch,commit,files,skipped,url}>}
 */
export async function publishProject({ dir, repo, owner, isPrivate = false, branch = 'main', message, apiFn, dryRun = false }) {
  if (typeof apiFn !== 'function') throw new PublishError('BAD_ARGUMENT', '缺少 apiFn')
  if (typeof repo !== 'string' || repo.trim() === '') throw new PublishError('BAD_ARGUMENT', '需要仓库名')
  if (typeof dir !== 'string' || dir.trim() === '') throw new PublishError('BAD_ARGUMENT', '需要本地目录')
  if (isAbsolute(dir) === false && dir.includes('~')) throw new PublishError('BAD_ARGUMENT', '目录请写完整路径，不要用 ~')

  const me = await req(apiFn, 'GET', '/user')
  const login = me?.login
  if (!login) throw new PublishError('NEEDS_USER', '读不到当前登录用户，重新连接一次 GitHub')
  const targetOwner = owner && owner.trim() !== '' ? owner.trim() : login

  // owner 填了自己 → 走 /user/repos；填了别人 → 必须先确认那是个组织。
  // 个人用户名下面没有 /orgs/<name>/repos 这个接口，直接发过去只会 404。
  const isSelf = targetOwner.toLowerCase() === String(login).toLowerCase()
  let isOrg = false
  if (!isSelf) {
    const orgRes = await apiFn('GET', `/orgs/${targetOwner}`)
    if (orgRes.status !== 200) {
      throw new PublishError(
        'NEEDS_USER',
        `${targetOwner} 不是你的账号，也不是一个你能访问的组织（HTTP ${orgRes.status}）。` +
        '发布只能发到自己名下或自己所属的组织。',
      )
    }
    isOrg = true
  }

  // 1) 仓库是否存在
  const lookup = await apiFn('GET', `/repos/${targetOwner}/${repo}`)
  const repoExists = lookup.status === 200
  if (!repoExists && lookup.status !== 404) {
    let detail = ''
    try { detail = JSON.parse(lookup.body)?.message ?? '' } catch { detail = lookup.message ?? '' }
    throw new PublishError(
      lookup.status >= 500 ? 'RETRY_LATER' : 'NEEDS_USER',
      `读取仓库失败：HTTP ${lookup.status}${detail ? '：' + detail : ''}`,
    )
  }
  if (!dryRun && !repoExists) {
    const createPath = isOrg ? `/orgs/${targetOwner}/repos` : '/user/repos'
    await req(apiFn, 'POST', createPath, { name: repo, private: isPrivate === true, auto_init: false })
  }

  // 2) 收集文件
  const collected = walkProjectDetailed(dir)
  const files = collected.files
  if (files.length === 0) {
    const parts = []
    if (collected.skipped.names > 0) parts.push(`${collected.skipped.names} 个疑似凭据文件`)
    if (collected.skipped.secrets > 0) parts.push(`${collected.skipped.secrets} 个含凭据的文件`)
    if (collected.skipped.symlinks > 0) parts.push(`${collected.skipped.symlinks} 个符号链接`)
    if (collected.skipped.ignored > 0) parts.push(`${collected.skipped.ignored} 个被 .gitignore 排除`)
    throw new PublishError('NEEDS_USER', parts.length > 0
      ? `没有可上传的文件（跳过了 ${parts.join('、')}）。把要传的文件放进目录，或去掉 .gitignore 里对应的规则。`
      : '目录里没有可上传的文件')
  }

  // 3) 若分支已存在，拿父提交/父树，做增量
  //
  // 这一步必须严格：新建 tree 时不带 base_tree，GitHub 会当成一棵全新的树，
  // 本地没有的旧文件在新树里就不存在，等于把远端仓库清空。所以只要分支存在、
  // 却读不到父提交或父树，就中止，绝不退化成「不带 base_tree 的建树」。
  let baseCommitSha = null
  let baseTreeSha = null
  const refRes = await apiFn('GET', `/repos/${targetOwner}/${repo}/git/ref/heads/${branch}`)
  if (refRes.status === 200) {
    try {
      const ref = JSON.parse(refRes.body)
      baseCommitSha = ref?.object?.sha ?? null
    } catch {
      throw new PublishError('RETRY_LATER', `分支 ${branch} 已存在，但读不出它的提交号。为防覆盖远端文件，已中止。`)
    }
    if (baseCommitSha === null) {
      throw new PublishError('RETRY_LATER', `分支 ${branch} 已存在，但读不出它的提交号。为防覆盖远端文件，已中止。`)
    }
    const commitRes = await apiFn('GET', `/repos/${targetOwner}/${repo}/git/commits/${baseCommitSha}`)
    if (commitRes.status !== 200) {
      throw new PublishError(
        'RETRY_LATER',
        `读不到分支 ${branch} 的父提交（HTTP ${commitRes.status}），为防覆盖远端已有的文件，已中止。` +
        ' 稍后重试；如果一直失败，换一个空分支名重新发布。',
      )
    }
    try {
      baseTreeSha = JSON.parse(commitRes.body)?.tree?.sha ?? null
    } catch {
      baseTreeSha = null
    }
    if (typeof baseTreeSha !== 'string' || baseTreeSha === '') {
      throw new PublishError('RETRY_LATER', `读不到分支 ${branch} 的父树，为防覆盖远端已有的文件，已中止。`)
    }
  } else if (refRes.status === 409) {
    // 409 是「仓库还是空的」——刚建好、一个 commit 都没有。这是首次发布的正常路径，
    // 不是错误：当作分支不存在继续走，会生成不带 base_tree 的第一个 tree。
    baseCommitSha = null
    baseTreeSha = null
  } else if (refRes.status !== 404) {
    throw new PublishError(
      'RETRY_LATER',
      `读不到分支 ${branch} 的状态（HTTP ${refRes.status}），无法判断是新增还是增量，已中止。` +
      ' 稍后重试。',
    )
  }

  // dryRun 到此为止：上面的都是只读探测，下面开始写。先把清单交出去。
  if (dryRun) {
    return {
      dryRun: true,
      owner: targetOwner,
      repo,
      branch,
      willCreateRepo: !repoExists,
      willBePrivate: isPrivate === true,
      branchExists: baseCommitSha !== null,
      files: files.length,
      totalBytes: files.reduce((sum, f) => sum + f.content.length, 0),
      skipped: collected.skipped,
      sample: files.slice(0, 20).map((f) => f.path),
      estimatedSeconds: Math.ceil(files.length * (WRITE_INTERVAL_MS / 1000)),
      note: baseCommitSha !== null
        ? `会增量提交到已有的分支 ${branch}，远端已有的其他文件保留。`
        : `会新建分支 ${branch}。`,
    }
  }

  // 4) 建 tree —— 内容直接内联进 tree 条目，不逐个建 blob
  //
  // 这是这个文件里最要紧的一处取舍。逐个建 blob 意味着 N 个文件要发 N 次写请求，
  // 而 GitHub 的「内容生成请求」按账号算，每小时只给 500 次：450 个文件就是 453 次，
  // 一次发布吃掉九成额度，同一小时内再发任何大目录都必然失败。
  //
  // tree 条目支持直接带 content（GitHub 自己写 blob 并算出 sha），所以整目录可以一次
  // 请求提交完。一次发布从 N+3 个写请求压到 3 个，限流问题从根上消失，只剩下请求体
  // 的字节预算——那个天花板高得多。
  //
  // 代价：单个 tree 请求体有上限（实测约 40MiB，官方未文档化），所以按字节切批，
  // 用 base_tree 链起来（每一批以上一批产出的 tree 为基底），最后只建一个 commit、
  // 只更新一次分支引用。
  const clock = { last: 0 }
  const batches = chunkByBytes(files, MAX_TREE_BODY_BYTES)
  let chainTreeSha = baseTreeSha

  for (const batch of batches) {
    const treePayload = {
      tree: batch.map((file) => ({
        path: file.path,
        mode: '100644',
        type: 'blob',
        // 二进制也照传：GitHub 按 base64 写入后再算 sha。
        content: file.content.toString('base64'),
      })),
    }
    // 第一批接父树（或什么都不接，视分支是否已存在）；之后每批接上一批产出的树。
    if (chainTreeSha) treePayload.base_tree = chainTreeSha
    const made = await writeReq(apiFn, 'POST', `/repos/${targetOwner}/${repo}/git/trees`, treePayload, clock)
    chainTreeSha = made.sha
  }

  const newTree = { sha: chainTreeSha }

  // 6) 建 commit
  const commitPayload = {
    message: typeof message === 'string' && message !== '' ? message : `dsh-gitdeck: 上传 ${files.length} 个文件`,
    tree: newTree.sha,
  }
  if (baseCommitSha) commitPayload.parents = [baseCommitSha]
  const newCommit = await writeReq(apiFn, 'POST', `/repos/${targetOwner}/${repo}/git/commits`, commitPayload, clock)

  // 7) 更新 / 创建分支引用
  if (baseCommitSha) {
    await writeReq(apiFn, 'PATCH', `/repos/${targetOwner}/${repo}/git/refs/heads/${branch}`, { sha: newCommit.sha }, clock)
  } else {
    await writeReq(apiFn, 'POST', `/repos/${targetOwner}/${repo}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: newCommit.sha,
    }, clock)
  }

  return {
    owner: targetOwner,
    repo,
    branch,
    commit: newCommit.sha,
    files: files.length,
    skipped: collected.skipped,
    url: `https://github.com/${targetOwner}/${repo}`,
  }
}

export { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_TREE_BODY_BYTES, WRITE_INTERVAL_MS }
