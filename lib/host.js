import { configure, DEFAULT_SCOPES } from './github.js'
import { configureRoutes, handleRequest, ROUTE_PREFIX } from './routes.js'
import { readAuth, useAuthPath } from './store.js'
import { resolveClient } from './embedded.js'
import { configureSession } from './session.js'
import { configureAuth } from './auth.js'
import { createPromptSection, createTool, DEFAULT_TOOL_NAME } from './tool.js'
import { createPublishPromptSection, createPublishTool, DEFAULT_PUBLISH_TOOL_NAME } from './publish-tool.js'

export const name = 'dsh-gitdeck'

export function apply(ctx, config = {}) {
  const maxBodyChars =
    typeof config?.maxBodyChars === 'number' && config.maxBodyChars > 0 ? config.maxBodyChars : 60000
  // 另一个插件也注册了 github_api，同名会让两者无法同时安装；默认带插件前缀。
  const toolName =
    typeof config?.toolName === 'string' && config.toolName.trim() !== '' ? config.toolName.trim() : undefined
  // 发布工具单独一个名字，也可覆盖。
  const publishToolName =
    typeof config?.publishToolName === 'string' && config.publishToolName.trim() !== ''
      ? config.publishToolName.trim()
      : undefined

  configure(config)
  useAuthPath(config)
  configureRoutes(config)

  // 登录凭据：config → 环境变量 → 内置（见 embedded.js）。scopes 也可配置。
  const client = resolveClient(config)
  // 配置里没给 clientId 时，用上次从面板存下的那个。它落在 auth.json 里，不是秘密。
  if (client.clientId === '') {
    const remembered = readAuth()?.clientId
    if (typeof remembered === 'string' && remembered !== '') client.clientId = remembered
  }
  const scopes = Array.isArray(config?.scopes) && config.scopes.length > 0
    ? config.scopes.map((value) => String(value)).filter(Boolean)
    : DEFAULT_SCOPES.split(' ').filter(Boolean)
  configureSession({ clientId: client.clientId, clientSecret: client.clientSecret, scopes })
  // 续期时要用到 client 凭据；设备流没有 secret，也可以刷（GitHub 明确支持）。
  configureAuth({ clientId: client.clientId, clientSecret: client.clientSecret })

  ctx.inject(['webServer'], (hostCtx) => {
    const dispose = hostCtx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: handleRequest,
    })
    hostCtx.effect(() => dispose, 'dsh-gitdeck: http routes')
  })

  ctx.inject(['tools', 'systemPrompt'], (agentCtx) => {
    agentCtx.tools.register(createTool({ maxBodyChars, toolName }))
    agentCtx.tools.register(createPublishTool({ toolName: publishToolName ?? DEFAULT_PUBLISH_TOOL_NAME }))
    agentCtx.systemPrompt.section(createPromptSection(toolName))
    agentCtx.systemPrompt.section(
      createPublishPromptSection(publishToolName ?? DEFAULT_PUBLISH_TOOL_NAME, toolName ?? DEFAULT_TOOL_NAME),
    )
  })
}
