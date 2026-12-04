// dsh-gitdeck — 内置公开客户端凭据解析（config > env > 内置；支持 XOR 掩码）
const EMBEDDED_CLIENT_ID = ''
const EMBEDDED_CLIENT_SECRET = ''

function decodeMasked(value) {
  if (Array.isArray(value) && value.length > 1) {
    const key = value[0]
    try { return Buffer.from(value.slice(1).map((b) => b ^ key)).toString('utf8') } catch { return '' }
  }
  return typeof value === 'string' ? value : ''
}

const pick = (v) => (typeof v === 'string' ? v.trim() : '')

export function resolveClient(config = {}) {
  const clientId = pick(config?.clientId) || pick(process.env.DSH_GITDECK_CLIENT_ID) || decodeMasked(EMBEDDED_CLIENT_ID)
  const clientSecret = pick(config?.clientSecret) || pick(process.env.DSH_GITDECK_CLIENT_SECRET) || decodeMasked(EMBEDDED_CLIENT_SECRET)
  return { clientId, clientSecret }
}

export const hasClientId = (c) => !!c && typeof c.clientId === 'string' && c.clientId !== ''
export const hasLoopbackCreds = (c) => hasClientId(c) && typeof c.clientSecret === 'string' && c.clientSecret !== ''
