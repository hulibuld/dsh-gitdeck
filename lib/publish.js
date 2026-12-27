import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep, resolve, isAbsolute } from 'node:path'

const MAX_FILES = 2000
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 40 * 1024 * 1024
// 单文件超过 1MB 或为二进制/空文件时走 POST /git/blobs，其余纯 UTF-8 文本直接原文内联进 git/trees。
const MAX_INLINE_TEXT_BYTES = 1 * 1024 * 1024
const MAX_TREE_BODY_BYTES = 6 * 1024 * 1024

const WRITE_INTERVAL_MS = 1000
const MAX_BACKOFF_MS = 60 * 1000
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.dsh-gitdeck', 'dist', 'build', '.next',
  '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.password-store',
])

const SKIP_FILES = new Set(['.netrc', '.pgpass', 'id_rsa', 'id_ed25519'])
const SKIP_FILE_PREFIXES = ['.env']
const SKIP_EXTS = ['.pem', '.key', '.p12']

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

/**
 * 判定文件上传方式：
 * - empty：0 字节空文件（走单次 git/blobs 并复用 SHA）
 * - blob：含 NUL 字节 / 非法 UTF-8 二进制 / 超过 1MB 的文本（走 base64 git/blobs）
 * - inline：<= 1MB 的纯 UTF-8 文本（直接原文内联进 git/trees）
 */
export function classifyFile(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { kind: 'empty' }
  const probeLen = Math.min(buffer.length, 8192)
  for (let i = 0; i < probeLen; i += 1) {
    if (buffer[i] === 0) return { kind: 'blob' }
  }
  let text
  try {
    text = utf8Decoder.decode(buffer)
  } catch {
    return { kind: 'blob' }
  }
  if (buffer.length > MAX_INLINE_TEXT_BYTES) return { kind: 'blob' }
  return { kind: 'inline', text }
}

/** 按 JSON 序列化后的真实 UTF-8 字节数分批，保证单批不撑爆 tree 请求体。 */
export function chunkByBytes(entries, budget) {
  const batches = []
  let current = []
  let used = 0
  for (const item of entries) {
    const serialized = Buffer.isBuffer(item?.content)
      ? JSON.stringify({ path: item.path, mode: item.mode ?? '100644', type: 'blob', content: item.content.toString('utf8') })
      : JSON.stringify(item)
    const cost = Buffer.byteLength(serialized, 'utf8') + 2
    if (current.length > 0 && used + cost > budget) {
      batches.push(current)
      current = []
      used = 0
    }
    current.push(item)
    used += cost
  }
  if (current.length > 0) batches.push(current)
  return batches
}

export function tooManyFilesMessage(count) {
  return `这个目录有 ${count} 个文件，超过单次上限 ${MAX_FILES} 个。` +
    '把子目录单独发布，或用 .gitignore 排除不需要的部分。'
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class PublishError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PublishError'
    this.code = code
  }
}

export function isBlockedName(name) {
  const lower = name.toLowerCase()
  if (SKIP_FILES.has(lower)) return true
  if (SKIP_FILE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true
  return SKIP_EXTS.some((ext) => lower.endsWith(ext))
}

export function detectSecret(buffer) {
  const text = buffer.subarray(0, 256 * 1024).toString('utf8')
  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) return label
  }
  return null
}

export function readIgnoreRules(root) {
  const file = join(root, '.gitignore')
  if (!existsSync(file)) return []
  let text
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const rules = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith('!')) continue
    rules.push({
      pattern: line.replace(/^\//, '').replace(/\/$/, ''),
      dirOnly: line.endsWith('/'),
      hasWildcard: line.includes('*'),
    })
  }
  return rules
}

export function isIgnoredByRules(relPath, isDir, rules) {
  const segments = relPath.split('/')
  const base = segments[segments.length - 1]
  const parents = segments.slice(0, -1)
  for (const rule of rules) {
    if (rule.dirOnly) {
      if (isDir && matches(rule, base)) return true
      if (parents.some((seg) => matches(rule, seg))) return true
      continue
    }
    if (matches(rule, base) || matches(rule, relPath)) return true
    if (parents.some((seg) => matches(rule, seg))) return true
  }
  return false
}

function matches(rule, value) {
  if (!rule.hasWildcard) return rule.pattern === value
  const rx = new RegExp(`^${rule.pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  return rx.test(value)
}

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
      if (total > MAX_TOTAL_BYTES) throw new PublishError('NEEDS_USER', '项目总体积超过 40MB，先精简再上传')
      const executable = process.platform !== 'win32' && (info.mode & 0o111) !== 0
      entries.push({ path: relPath, full, size: info.size, executable })
      if (entries.length > MAX_FILES) {
        const err = new PublishError('TOO_MANY_FILES', tooManyFilesMessage(entries.length))
        err.count = entries.length
        err.limit = MAX_FILES
        throw err
      }
    }
  }
  walk(base)

  const files = []
  for (const entry of entries) {
    let content
    try { content = readFileSync(entry.full) } catch { continue }
    if (detectSecret(content) !== null) { skipped.secrets += 1; continue }
    files.push({ path: entry.path, content, executable: entry.executable })
  }
  return { files, skipped }
}

export function walkProject(root, options = {}) {
  return walkProjectDetailed(root, options).files
}

function failureOf(res, method, path) {
  let detail = ''
  try { detail = JSON.parse(res.body)?.message ?? '' } catch { detail = res.message ?? '' }
  if (res.status === 403 || res.status === 429) {
    const wait = typeof res.retryAfter === 'number'
      ? `大约 ${Math.max(1, Math.ceil(res.retryAfter / 60))} 分钟后`
      : '大约一小时后'
    const err = new PublishError(
      'RETRY_LATER',
      `GitHub 写入额度用完了：${wait}再试，或者这次少传一些。`,
    )
    err.status = res.status
    err.retryAfter = typeof res.retryAfter === 'number' ? res.retryAfter : null
    return err
  }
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

async function writeReq(apiFn, method, path, body, clock) {
  const wait = WRITE_INTERVAL_MS - (Date.now() - clock.last)
  if (wait > 0) await sleep(wait)
  for (let attempt = 1; attempt <= 2; attempt++) {
    clock.last = Date.now()
    const res = await apiFn(method, path, body)
    if (res.status === 200 || res.status === 201) {
      try { return res.body ? JSON.parse(res.body) : null } catch { return null }
    }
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
 * 把一个本地目录发布到 owner/repo（仓库不存在自动建，默认私有）。
 * @returns {Promise<{owner,repo,branch,commit,files,skipped,url}>}
 */
export async function publishProject({ dir, repo, owner, isPrivate = true, branch = 'main', message, apiFn, dryRun = false }) {
  if (typeof apiFn !== 'function') throw new PublishError('BAD_ARGUMENT', '缺少 apiFn')
  if (typeof repo !== 'string' || repo.trim() === '') throw new PublishError('BAD_ARGUMENT', '需要仓库名')
  if (typeof dir !== 'string' || dir.trim() === '') throw new PublishError('BAD_ARGUMENT', '需要本地目录')
  if (isAbsolute(dir) === false && dir.includes('~')) throw new PublishError('BAD_ARGUMENT', '目录请写完整路径，不要用 ~')

  const me = await req(apiFn, 'GET', '/user')
  const login = me?.login
  if (!login) throw new PublishError('NEEDS_USER', '读不到当前登录用户，重新连接一次 GitHub')
  const targetOwner = owner && owner.trim() !== '' ? owner.trim() : login

  const isSelf = targetOwner.toLowerCase() === String(login).toLowerCase()
  let isOrg = false
  if (!isSelf) {
    const orgRes = await apiFn('GET', `/orgs/${targetOwner}`)
    if (orgRes.status !== 200) {
      throw new PublishError(
        'NEEDS_USER',
        `${targetOwner} 不是你的账号，也不是一个你能访问的组织（HTTP ${orgRes.status}）。发布只能发到自己名下或自己所属的组织。`,
      )
    }
    isOrg = true
  }

  // 1) 仓库是否存在
  const lookup = await apiFn('GET', `/repos/${targetOwner}/${repo}`)
  const repoExists = lookup.status === 200
  let repoDefaultBranch = null
  if (repoExists) {
    try { repoDefaultBranch = JSON.parse(lookup.body)?.default_branch ?? null } catch { /* ignore */ }
  }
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
    const created = await req(apiFn, 'POST', createPath, { name: repo, private: isPrivate !== false, auto_init: false })
    if (typeof created?.default_branch === 'string' && created.default_branch !== '') {
      repoDefaultBranch = created.default_branch
    }
  }

  // 2) 收集文件并分类
  const collected = walkProjectDetailed(dir)
  const files = collected.files
  if (files.length === 0) {
    const parts = []
    if (collected.skipped.names > 0) parts.push(`${collected.skipped.names} 个凭据文件`)
    if (collected.skipped.secrets > 0) parts.push(`${collected.skipped.secrets} 个含密钥文件`)
    if (collected.skipped.symlinks > 0) parts.push(`${collected.skipped.symlinks} 个符号链接`)
    if (collected.skipped.ignored > 0) parts.push(`${collected.skipped.ignored} 个 .gitignore 排除`)
    throw new PublishError('NEEDS_USER', parts.length > 0
      ? `没有可上传的文件（跳过了 ${parts.join('、')}）。`
      : '目录里没有可上传的文件')
  }

  const classified = files.map((file) => ({
    ...file,
    mode: file.executable ? '100755' : '100644',
    cls: classifyFile(file.content),
  }))

  let blobCount = 0
  let hasEmpty = false
  let executableFiles = 0
  const previewTreeEntries = []
  for (const item of classified) {
    if (item.executable) executableFiles += 1
    if (item.cls.kind === 'inline') {
      previewTreeEntries.push({ path: item.path, mode: item.mode, type: 'blob', content: item.cls.text })
    } else if (item.cls.kind === 'empty') {
      hasEmpty = true
      previewTreeEntries.push({ path: item.path, mode: item.mode, type: 'blob', sha: '0'.repeat(40) })
    } else {
      blobCount += 1
      previewTreeEntries.push({ path: item.path, mode: item.mode, type: 'blob', sha: '0'.repeat(40) })
    }
  }
  const treeBatchesEstimate = Math.max(1, chunkByBytes(previewTreeEntries, MAX_TREE_BODY_BYTES).length)
  const estimatedRequests = blobCount + (hasEmpty ? 1 : 0) + treeBatchesEstimate + 2

  // 3) 检查目标分支状态
  let baseCommitSha = null
  let baseTreeSha = null
  let wasEmptyRepo = false
  const refRes = await apiFn('GET', `/repos/${targetOwner}/${repo}/git/ref/heads/${branch}`)
  if (refRes.status === 200) {
    try {
      const ref = JSON.parse(refRes.body)
      baseCommitSha = ref?.object?.sha ?? null
    } catch {
      throw new PublishError('RETRY_LATER', `分支 ${branch} 已存在，但读不出提交号，已中止以防覆盖。`)
    }
    if (baseCommitSha === null) {
      throw new PublishError('RETRY_LATER', `分支 ${branch} 已存在，但读不出提交号，已中止以防覆盖。`)
    }
    const commitRes = await apiFn('GET', `/repos/${targetOwner}/${repo}/git/commits/${baseCommitSha}`)
    if (commitRes.status !== 200) {
      throw new PublishError(
        'RETRY_LATER',
        `读不到分支 ${branch} 的父提交（HTTP ${commitRes.status}），为防覆盖远端文件已中止。`,
      )
    }
    try {
      baseTreeSha = JSON.parse(commitRes.body)?.tree?.sha ?? null
    } catch {
      baseTreeSha = null
    }
    if (typeof baseTreeSha !== 'string' || baseTreeSha === '') {
      throw new PublishError('RETRY_LATER', `读不到分支 ${branch} 的父树，为防覆盖远端文件已中止。`)
    }
  } else if (refRes.status === 409) {
    // 409 = 空仓库（0 commit）：Git Data API 需要先通过 Contents API 激活对象库。
    wasEmptyRepo = true
    baseCommitSha = null
    baseTreeSha = null
  } else if (refRes.status !== 404) {
    throw new PublishError(
      'RETRY_LATER',
      `读不到分支 ${branch} 的状态（HTTP ${refRes.status}），已中止。`,
    )
  }

  if (dryRun) {
    return {
      dryRun: true,
      owner: targetOwner,
      repo,
      branch,
      willCreateRepo: !repoExists,
      willBePrivate: isPrivate !== false,
      branchExists: baseCommitSha !== null,
      files: files.length,
      binaryFiles: blobCount,
      executableFiles,
      totalBytes: files.reduce((sum, f) => sum + f.content.length, 0),
      skipped: collected.skipped,
      sample: files.slice(0, 20).map((f) => f.path),
      estimatedRequests,
      estimatedSeconds: Math.max(2, estimatedRequests),
      note: baseCommitSha !== null
        ? `增量提交到已有分支 ${branch}，远端其他文件保留。`
        : `新建分支 ${branch}。`,
    }
  }

  const clock = { last: 0 }

  // 4) 空仓库自举：激活 Git 对象库（最终无 base_tree 建全量树，不会残留占位文件）
  let emptyBootstrapHasTargetRef = false
  if (wasEmptyRepo) {
    await writeReq(
      apiFn,
      'PUT',
      `/repos/${targetOwner}/${repo}/contents/.dsh-gitdeck-init`,
      { message: 'chore: initialize empty repository', content: 'aW5pdAo=', branch },
      clock,
    )
    // 空仓 PUT /contents 会创建仓库默认分支；若目标分支名与默认分支不同，需用 POST /git/refs 创建。
    if (repoDefaultBranch === null || repoDefaultBranch === branch) {
      emptyBootstrapHasTargetRef = true
    } else {
      const checkRef = await apiFn('GET', `/repos/${targetOwner}/${repo}/git/ref/heads/${branch}`)
      emptyBootstrapHasTargetRef = checkRef.status === 200
    }
  }

  // 5) 二进制 / 大文本 / 空文件先走 POST /git/blobs，纯 UTF-8 小文本原文内联
  let emptyBlobSha = null
  const treeEntries = []
  for (const item of classified) {
    if (item.cls.kind === 'inline') {
      treeEntries.push({
        path: item.path,
        mode: item.mode,
        type: 'blob',
        content: item.cls.text,
      })
      continue
    }
    if (item.cls.kind === 'empty') {
      if (emptyBlobSha === null) {
        const blob = await writeReq(
          apiFn,
          'POST',
          `/repos/${targetOwner}/${repo}/git/blobs`,
          { content: '', encoding: 'utf-8' },
          clock,
        )
        emptyBlobSha = blob.sha
      }
      treeEntries.push({
        path: item.path,
        mode: item.mode,
        type: 'blob',
        sha: emptyBlobSha,
      })
      continue
    }
    const blob = await writeReq(
      apiFn,
      'POST',
      `/repos/${targetOwner}/${repo}/git/blobs`,
      { content: item.content.toString('base64'), encoding: 'base64' },
      clock,
    )
    treeEntries.push({
      path: item.path,
      mode: item.mode,
      type: 'blob',
      sha: blob.sha,
    })
  }

  // 6) 按真实 JSON 字节串行分批建 tree（第 0 批接 baseTreeSha，后续每批接上一批 tree sha）
  const batches = chunkByBytes(treeEntries, MAX_TREE_BODY_BYTES)
  let chainTreeSha = baseTreeSha
  for (const batch of batches) {
    const treePayload = { tree: batch }
    if (chainTreeSha) treePayload.base_tree = chainTreeSha
    const made = await writeReq(apiFn, 'POST', `/repos/${targetOwner}/${repo}/git/trees`, treePayload, clock)
    chainTreeSha = made.sha
  }

  // 7) 建 commit
  const commitPayload = {
    message: typeof message === 'string' && message !== '' ? message : `dsh-gitdeck: 上传 ${files.length} 个文件`,
    tree: chainTreeSha,
  }
  if (baseCommitSha) commitPayload.parents = [baseCommitSha]
  const newCommit = await writeReq(apiFn, 'POST', `/repos/${targetOwner}/${repo}/git/commits`, commitPayload, clock)

  // 8) 更新或创建分支引用（仅限空仓自举场景允许 force: true，非空仓严禁 force）
  if (baseCommitSha) {
    await writeReq(apiFn, 'PATCH', `/repos/${targetOwner}/${repo}/git/refs/heads/${branch}`, { sha: newCommit.sha }, clock)
  } else if (wasEmptyRepo && emptyBootstrapHasTargetRef) {
    await writeReq(apiFn, 'PATCH', `/repos/${targetOwner}/${repo}/git/refs/heads/${branch}`, { sha: newCommit.sha, force: true }, clock)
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
    binaryFiles: blobCount,
    executableFiles,
    skipped: collected.skipped,
    url: `https://github.com/${targetOwner}/${repo}`,
  }
}

export { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_INLINE_TEXT_BYTES, MAX_TREE_BODY_BYTES, WRITE_INTERVAL_MS }
