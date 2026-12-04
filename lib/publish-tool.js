import { callApi } from './github.js'
import { refreshIfNeeded } from './auth.js'
import { isReadOnly, recordCall } from './store.js'
import { publishProject, MAX_FILES } from './publish.js'

export const DEFAULT_PUBLISH_TOOL_NAME = 'gitdeck_publish'

/**
 * 整目录发布工具。
 *
 * 面板上那条表单只解决「人在界面上点」这一种情况。但这个插件的主要使用者是通过
 * 工具调用的模型：它要传一个项目，只能自己用通用接口拼 blobs → trees → commits →
 * refs 四步，每次重新拼，而且不知道单次上限、不知道软链不跟随、不知道会被内容扫描
 * 挡下来，撞到 403 才回头问人。所以把整目录发布本身做成工具。
 *
 * dryRun 是给模型的自查手段：只算不写，先知道会传多少个文件、跳过什么，再决定要
 * 不要真发。人不需要先看清单，模型自己会看。
 */
export function createPublishTool({ toolName = DEFAULT_PUBLISH_TOOL_NAME } = {}) {
  return {
    name: toolName,
    description:
      'Publish a whole local directory to a GitHub repository in one call: creates the repo if it does not ' +
      'exist, uploads every file, and commits incrementally when the branch already exists. ' +
      `Hard limits baked in: at most ${MAX_FILES} files per call (GitHub allows 500 content-generating ` +
      'requests per hour, so larger directories must be split), 8MB per file, 20MB total. ' +
      'Symbolic links are never followed. Files that look like credentials are skipped automatically ' +
      '(.ssh/.aws/.gnupg/.kube/.docker/.password-store directories; .env*, .netrc, .pgpass, id_rsa, ' +
      'id_ed25519, *.pem, *.key, *.p12 by name; ghp_/gho_/github_pat_/sk_live_/AKIA/PRIVATE KEY by content). ' +
      'Pass dryRun:true first to preview the file count, total size and what would be skipped without ' +
      'writing anything, then call again without it to actually publish.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: {
          type: 'string',
          description: '本地目录的绝对路径。不要用 ~，写成 /Users/name/project 这样的完整路径。',
        },
        repo: {
          type: 'string',
          description: '仓库名，不带 owner，例如 my-plugin。',
        },
        owner: {
          type: 'string',
          description: '仓库所有者。省略就用当前授权账号。填别人时对方必须是你能访问的组织。',
        },
        private: {
          type: 'boolean',
          description: '新建仓库时是否私有。默认 true；只有确实要公开时才传 false。',
        },
        branch: {
          type: 'string',
          description: '分支名，默认 main。分支已存在就走增量提交，远端其他文件保留。',
        },
        message: {
          type: 'string',
          description: '提交信息。省略时自动生成。',
        },
        dryRun: {
          type: 'boolean',
          description:
            '只预览不写入：返回文件数、总体积、会跳过什么、是否会新建仓库、预估耗时。修改任何远端状态前先用它确认。',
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
          totalBytes: { type: 'integer' },
          estimatedSeconds: { type: 'integer' },
          willCreateRepo: { type: 'boolean' },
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
            ? '（改参数后可以直接重试）'
            : value?.code === 'RETRY_LATER'
              ? '（等一会可以重试）'
              : value?.code === 'NEEDS_USER'
                ? '（需要用户动手）'
                : ''
          return [{ type: 'text', text: `${toolName} -> 失败[${value?.code ?? 'UNKNOWN'}]${hint}：${value?.error ?? '未知错误'}` }]
        }
        if (value.dryRun === true) {
          const skipped = value.skipped ?? {}
          const parts = []
          if (skipped.names > 0) parts.push(`${skipped.names} 个凭据文件`)
          if (skipped.secrets > 0) parts.push(`${skipped.secrets} 个含密钥的文件`)
          if (skipped.symlinks > 0) parts.push(`${skipped.symlinks} 个符号链接`)
          if (skipped.ignored > 0) parts.push(`${skipped.ignored} 个被 .gitignore 排除`)
          return [{
            type: 'text',
            text:
              `预览：${value.owner}/${value.repo}（${value.branch}）\n` +
              `${value.willCreateRepo ? '会新建仓库' : '仓库已存在'}；` +
              `${value.branchExists ? '增量提交到已有分支' : '新建分支'}\n` +
              `${value.files} 个文件 / ${Math.round((value.totalBytes ?? 0) / 1024)}KB，` +
              `预计 ${value.estimatedSeconds} 秒\n` +
              (parts.length > 0 ? `会跳过：${parts.join('、')}\n` : '') +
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
    // 发布是写操作，并发跑两个会互相抢同一棵 tree。
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const started = Date.now()
      const dir = typeof args?.dir === 'string' ? args.dir.trim() : ''
      const repo = typeof args?.repo === 'string' ? args.repo.trim() : ''
      const dryRun = args?.dryRun === true
      const finish = (result) => {
        recordCall({
          method: 'PUBLISH',
          path: `${repo || '(空)'}${dryRun ? ' (dryRun)' : ''}`,
          status: result.ok === true ? 200 : 400,
          ok: result.ok === true,
          ms: Date.now() - started,
          error: result.ok === true ? null : (result.error ?? null),
        })
        return result
      }

      if (dir === '' || repo === '') {
        return finish({ ok: false, error: '需要 dir 和 repo 两个参数' })
      }
      // 只读模式拦真实写入，但不拦 dryRun——预览不动任何东西，拦下来只会让模型没法自查。
      if (isReadOnly() && !dryRun) {
        return finish({
          ok: false,
          error: '只读模式开着，发布被拦下了。需要真发就在面板「设置」里关掉只读，或者先用 dryRun:true 预览。',
        })
      }
      const authToken = await refreshIfNeeded()
      if (authToken === null) {
        return finish({ ok: false, error: 'GitHub 还没连接。先点输入框左下角的 Git 按钮授权，再发布。' })
      }

      try {
        const result = await publishProject({
          dir,
          repo,
          owner: typeof args?.owner === 'string' && args.owner.trim() !== '' ? args.owner.trim() : undefined,
          isPrivate: args?.private !== false,
          branch: typeof args?.branch === 'string' && args.branch.trim() !== '' ? args.branch.trim() : 'main',
          message: typeof args?.message === 'string' && args.message !== '' ? args.message : undefined,
          dryRun,
          apiFn: async (method, path, body) => {
            const current = (await refreshIfNeeded()) ?? authToken
            return callApi({ token: current, method, path, body })
          },
        })
        return finish({ ok: true, ...result })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // code 是给模型看的：它据此决定自己改参数、叫用户动手、还是等一会再来。
        const code = typeof error?.code === 'string' ? error.code : 'INTERNAL'
        return finish({ ok: false, error: message, code })
      }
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
      'directory, then publish. Do not rebuild the upload by hand with ' +
      `${apiToolName} (blobs → trees → commits → refs): ${toolName} already handles incremental commits, ` +
      'credential scanning, symlink skipping and GitHub rate limits. Report the returned url and file count. ' +
      'If it fails because the directory has too many files, tell the user the exact limit and suggest ' +
      'publishing a subdirectory or adding a .gitignore.',
  }
}
