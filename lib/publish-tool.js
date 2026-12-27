import { callApi } from './github.js'
import { refreshIfNeeded } from './auth.js'
import { isReadOnly, recordCall } from './store.js'
import { publishProject, MAX_FILES } from './publish.js'

export const DEFAULT_PUBLISH_TOOL_NAME = 'gitdeck_publish'

/**
 * 面板路由与模型工具共用的发布执行器：统一做参数校验、只读拦截、令牌续期与调用留痕。
 */
export async function executePublish(input = {}) {
  const started = Date.now()
  const dir = typeof input.dir === 'string' ? input.dir.trim() : ''
  const repo = typeof input.repo === 'string' ? input.repo.trim() : ''
  const owner = typeof input.owner === 'string' && input.owner.trim() !== '' ? input.owner.trim() : undefined
  const branch = typeof input.branch === 'string' && input.branch.trim() !== '' ? input.branch.trim() : 'main'
  const message = typeof input.message === 'string' && input.message !== '' ? input.message : undefined
  const isPrivate = input.private !== false
  const dryRun = input.dryRun === true

  const finish = (result, httpStatus) => {
    recordCall({
      method: 'PUBLISH',
      path: `${owner ? `${owner}/` : ''}${repo || '(空)'}${dryRun ? ' (预览)' : ''}`,
      status: httpStatus ?? (result.ok === true ? 200 : 400),
      ok: result.ok === true,
      ms: Date.now() - started,
      error: result.ok === true ? null : (result.error ?? null),
    })
    return result
  }

  if (dir === '' || repo === '') {
    return finish({ ok: false, error: '需要 dir 和 repo 两个参数', code: 'BAD_ARGUMENT' }, 400)
  }
  if (isReadOnly() && !dryRun) {
    return finish({
      ok: false,
      error: '只读模式已开启，写操作被拦截。可在「设置」关闭只读，或先用预览。',
      code: 'BLOCKED_BY_PARENT',
    }, 403)
  }
  const authToken = await refreshIfNeeded()
  if (authToken === null) {
    return finish({
      ok: false,
      error: 'GitHub 尚未连接，请先点击左下角 Git 按钮授权。',
      code: 'NEEDS_USER',
    }, 401)
  }

  try {
    const result = await publishProject({
      dir,
      repo,
      owner,
      isPrivate,
      branch,
      message,
      dryRun,
      apiFn: async (method, path, body) => {
        const current = (await refreshIfNeeded()) ?? authToken
        return callApi({ token: current, method, path, body })
      },
    })
    return finish({ ok: true, ...result }, 200)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    const code = typeof error?.code === 'string' ? error.code : 'INTERNAL'
    return finish({ ok: false, error: msg, code }, error?.status ?? 400)
  }
}

export function createPublishTool({ toolName = DEFAULT_PUBLISH_TOOL_NAME } = {}) {
  return {
    name: toolName,
    description:
      'Publish a whole local directory to a GitHub repository in one call: creates the repo if it does not ' +
      'exist (private by default), uploads UTF-8 text inline and binary/large files via git blobs while preserving ' +
      `executable bits, and commits incrementally when the branch already exists. Limits: at most ${MAX_FILES} files ` +
      'per call, 8MB per file, 40MB total. Symbolic links are never followed and credential files/secrets are skipped. ' +
      'Pass dryRun:true first to preview before writing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: {
          type: 'string',
          description: '本地目录的绝对路径（不要用 ~）。',
        },
        repo: {
          type: 'string',
          description: '仓库名，不带 owner，例如 my-plugin。',
        },
        owner: {
          type: 'string',
          description: '仓库所有者；省略则用当前授权账号。',
        },
        private: {
          type: 'boolean',
          description: '新建仓库时是否私有，默认 true。',
        },
        branch: {
          type: 'string',
          description: '分支名，默认 main。分支已存在则增量提交。',
        },
        message: {
          type: 'string',
          description: '提交说明，省略时自动生成。',
        },
        dryRun: {
          type: 'boolean',
          description: '仅预览不写入：返回文件数、总体积、二进制数、预计请求数与跳过项。',
        },
      },
      required: ['dir', 'repo'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          error: { type: 'string' },
          code: { type: 'string' },
          dryRun: { type: 'boolean' },
          owner: { type: 'string' },
          repo: { type: 'string' },
          branch: { type: 'string' },
          commit: { type: 'string' },
          url: { type: 'string' },
          files: { type: 'integer' },
          binaryFiles: { type: 'integer' },
          executableFiles: { type: 'integer' },
          totalBytes: { type: 'integer' },
          estimatedRequests: { type: 'integer' },
          estimatedSeconds: { type: 'integer' },
          willCreateRepo: { type: 'boolean' },
          willBePrivate: { type: 'boolean' },
          branchExists: { type: 'boolean' },
          note: { type: 'string' },
          sample: { type: 'array', items: { type: 'string' } },
          skipped: { type: 'object', additionalProperties: true },
        },
        required: ['ok'],
      },
      render: (args, value) => {
        if (value?.ok !== true) {
          const hint = value?.code === 'BAD_ARGUMENT'
            ? '（改参数可重试）'
            : value?.code === 'RETRY_LATER'
              ? '（稍后可重试）'
              : value?.code === 'NEEDS_USER'
                ? '（需用户处理）'
                : ''
          return [{ type: 'text', text: `${toolName} -> 失败[${value?.code ?? 'UNKNOWN'}]${hint}：${value?.error ?? '未知错误'}` }]
        }
        if (value.dryRun === true) {
          const skipped = value.skipped ?? {}
          const parts = []
          if (skipped.names > 0) parts.push(`${skipped.names} 凭据文件`)
          if (skipped.secrets > 0) parts.push(`${skipped.secrets} 含密钥`)
          if (skipped.symlinks > 0) parts.push(`${skipped.symlinks} 软链`)
          if (skipped.ignored > 0) parts.push(`${skipped.ignored} 忽略`)
          return [{
            type: 'text',
            text:
              `预览：${value.owner}/${value.repo}（${value.branch}）\n` +
              `${value.willCreateRepo ? '将新建仓库' : '仓库已存在'}；${value.branchExists ? '增量提交' : '新建分支'}\n` +
              `${value.files} 文件（二进制 ${value.binaryFiles ?? 0}）/ ${Math.round((value.totalBytes ?? 0) / 1024)}KB，约 ${value.estimatedRequests ?? value.estimatedSeconds} 次请求\n` +
              (parts.length > 0 ? `跳过：${parts.join('、')}\n` : '') +
              `${value.note ?? ''}`,
          }]
        }
        return [{
          type: 'text',
          text: `${toolName} -> 已发布 ${value.files} 个文件到 ${value.url}（${value.branch} · ${String(value.commit ?? '').slice(0, 7)}）`,
        }]
      },
    },
    timeoutMs: 15 * 60 * 1000,
    isConcurrencySafe: () => false,
    async execute(args) {
      return executePublish(args)
    },
  }
}

export function createPublishPromptSection(toolName = DEFAULT_PUBLISH_TOOL_NAME, apiToolName = 'gitdeck_github_api') {
  return {
    name: `tool:${toolName}`,
    order: 113,
    text:
      `Use ${toolName} when the user asks to put a local folder or project on GitHub, create a repository ` +
      'from a directory, or upload files in bulk. Pass dryRun:true first when the user has not confirmed the ' +
      `directory, then publish. Do not rebuild the upload by hand with ${apiToolName}: ${toolName} already handles ` +
      'incremental commits, UTF-8/binary encoding, executable bits, credential scanning, symlink skipping and rate limits.',
  }
}
