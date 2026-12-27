import { configure, DEFAULT_SCOPES } from './github.js'
import { configureRoutes, handleRequest, ROUTE_PREFIX } from './routes.js'
import { readAuth, useAuthPath } from './store.js'
import { configureSession } from './session.js'
import { configureAuth } from './auth.js'
import { createPromptSection, createTool, DEFAULT_TOOL_NAME } from './tool.js'
import { createPublishPromptSection, createPublishTool, DEFAULT_PUBLISH_TOOL_NAME } from './publish-tool.js'

export const name = 'dsh-gitdeck'

const pick = (v) => (typeof v === 'string' ? v.trim() : '')

/** 凭据解析：config > 环境变量 > auth.json 记住的 clientId（不内置任何作者 OAuth App）。 */
export function resolveClient(config = {}) {
  const fromConfigId = pick(config?.clientId)
  const fromConfigSecret = pick(config?.clientSecret)
  if (fromConfigId !== '') {
    return { clientId: fromConfigId, clientSecret: fromConfigSecret, source: 'config' }
  }
  const fromEnvId = pick(process.env.DSH_GITDECK_CLIENT_ID)
  const fromEnvSecret = pick(process.env.DSH_GITDECK_CLIENT_SECRET)
  if (fromEnvId !== '') {
    return { clientId: fromEnvId, clientSecret: fromEnvSecret, source: 'env' }
  }
  const remembered = pick(readAuth()?.clientId)
  if (remembered !== '') {
    return { clientId: remembered, clientSecret: '', source: 'saved' }
  }
  return { clientId: '', clientSecret: '', source: null }
}

export function apply(ctx, config = {}) {
  const maxBodyChars =
    typeof config?.maxBodyChars === 'number' && config.maxBodyChars > 0 ? config.maxBodyChars : 60000
  const toolName =
    typeof config?.toolName === 'string' && config.toolName.trim() !== '' ? config.toolName.trim() : undefined
  const publishToolName =
    typeof config?.publishToolName === 'string' && config.publishToolName.trim() !== ''
      ? config.publishToolName.trim()
      : undefined

  configure(config)
  useAuthPath(config)
  configureRoutes(config)

  const client = resolveClient(config)
  const scopes = Array.isArray(config?.scopes) && config.scopes.length > 0
    ? config.scopes.map((value) => String(value)).filter(Boolean)
    : DEFAULT_SCOPES.split(' ').filter(Boolean)
  configureSession({ clientId: client.clientId, clientSecret: client.clientSecret, source: client.source, scopes })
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
