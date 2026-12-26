import { callApi } from './github.js'
import { refreshIfNeeded } from './auth.js'
import { isReadOnly, recordCall } from './store.js'

const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']

// 工具名必须全局唯一：别的 GitHub 插件可能占用 `github_api`，同名会让两者无法同时
// 安装。默认带插件前缀，可用 config.toolName 覆盖。
export const DEFAULT_TOOL_NAME = 'gitdeck_github_api'

export function createTool({ maxBodyChars = 60000, toolName = DEFAULT_TOOL_NAME } = {}) {
  return {
    name: toolName,
    description:
      'Call the GitHub REST or GraphQL API with the GitHub account the user connected through the composer button. ' +
      'Use it for issues, pull requests, repositories, gists, workflow runs, contents, POST /graphql, and any other ' +
      'api.github.com endpoint. Read first; explain before destructive writes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        method: {
          type: 'string',
          enum: METHODS,
          description: 'HTTP 方法：GET / POST / PATCH / PUT / DELETE。',
        },
        path: {
          type: 'string',
          description:
            '相对 https://api.github.com 的路径，以 / 开头，例如 /repos/{owner}/{repo}/issues 或 /graphql。' +
            '允许查询串（/search/issues?q=repo:a/b is:open），空格与非 ASCII 段会自动编码。',
        },
        body: {
          type: 'object',
          additionalProperties: true,
          description: '写操作或 /graphql 的 JSON 请求体，可省略。',
        },
      },
      required: ['method', 'path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'integer' },
          error: { type: 'string' },
          body: { type: 'string' },
          rateLimit: { type: 'string' },
          nextPage: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (args, value) => {
        const header = `${toolName} ${String(args?.method ?? '').toUpperCase()} ${String(args?.path ?? '')} -> HTTP ${value?.status ?? 0}`
        const meta = value?.nextPage ? `\nnextPage: ${value.nextPage}` : ''
        const payload = value?.error ?? value?.body ?? ''
        return [{
          type: 'text',
          text: `${header}${meta}\n${payload}`.slice(0, 4000),
        }]
      },
    },
    timeoutMs: 60000,
    isConcurrencySafe: (args) => String(args?.method ?? '').toUpperCase() === 'GET',
    async execute(args, exec) {
      const started = Date.now()
      const method = typeof args?.method === 'string' ? args.method.toUpperCase() : ''
      const path = typeof args?.path === 'string' ? args.path : ''
      const finish = (result) => {
        recordCall({
          method,
          path,
          status: result.status,
          ok: result.ok === true,
          ms: Date.now() - started,
          error: result.ok === true ? null : (result.error ?? null),
        })
        return result
      }

      if (!METHODS.includes(method)) {
        return finish({ ok: false, status: 400, error: `不认识的 method：${String(args?.method ?? '')}（可用 ${METHODS.join('/')}）` })
      }
      if (isReadOnly() && method !== 'GET') {
        return finish({
          ok: false,
          status: 403,
          error: `只读模式开着，${method} 被拦下了。需要写操作就在面板「设置」里关掉只读，或者自己改完再让我看。`,
        })
      }
      const authToken = await refreshIfNeeded()
      if (authToken === null) {
        return finish({
          ok: false,
          status: 401,
          error: 'GitHub 还没连接。点对话框左下角的 Git 按钮授权（设备流或粘贴 Token），再继续。',
        })
      }
      let result = await callApi({
        token: authToken,
        method,
        path,
        body: args?.body,
        maxBodyChars,
        signal: exec?.signal,
      })
      // 401 兜底：短命令牌可能在两次调用之间刚到点。续期一次再试，用户全程无感。
      if (result.status === 401) {
        const renewed = await refreshIfNeeded({ force: true })
        if (renewed !== null && renewed !== authToken) {
          result = await callApi({
            token: renewed,
            method,
            path,
            body: args?.body,
            maxBodyChars,
            signal: exec?.signal,
          })
        }
      }
      return finish({
        ok: result.status >= 200 && result.status < 300,
        status: result.status,
        ...(result.message !== undefined ? { error: result.message } : {}),
        ...(result.body !== undefined ? { body: result.body } : {}),
        ...(result.rateLimit !== undefined ? { rateLimit: result.rateLimit } : {}),
        ...(result.nextPage !== undefined ? { nextPage: result.nextPage } : {}),
      })
    },
  }
}

export function createPromptSection(toolName = DEFAULT_TOOL_NAME) {
  return {
    name: `tool:${toolName}`,
    order: 112,
    text:
      'The user may connect a GitHub account through the Git button at the bottom-left of the chat composer ' +
      `(OAuth device flow or a personal access token). When connected, use the ${toolName} tool to act on that ` +
      `account: issues, pull requests, repositories, gists, workflow runs, contents, POST /graphql, etc. Prefer read-only calls ` +
      `first and explain what will change before destructive writes. If ${toolName} reports that GitHub is not ` +
      'connected or returns status 401, do not retry — ask the user to click the Git button in the composer and ' +
      'authorize. If it reports that read-only mode is on (status 403 on a write), do not retry either: tell the ' +
      'user to switch read-only off in the Git panel settings.',
  }
}
