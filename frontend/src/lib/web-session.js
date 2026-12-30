// Scoped Bearer session fallback strictly for cross-origin web/PWA builds (e.g. Vercel -> Workers)
// where Brave Shields or third-party cookie restrictions block SameSite=None cookies.
// Same-origin builds keep using HttpOnly cookies exclusively and never touch this key.
import { MOBILE } from './mobile.js'
import { configuredApiBase } from './app-base.js'

export const WEB_TOKEN_KEY = 'gym_web_session'

export const webCrossOrigin = () => !MOBILE && !!configuredApiBase()

export function getWebSessionToken() {
  if (!webCrossOrigin()) return null
  try { return localStorage.getItem(WEB_TOKEN_KEY) || null } catch { return null }
}

export function setWebSessionToken(tok) {
  if (!webCrossOrigin()) return
  try {
    if (typeof tok === 'string' && tok) localStorage.setItem(WEB_TOKEN_KEY, tok)
    else localStorage.removeItem(WEB_TOKEN_KEY)
  } catch { /* storage blocked */ }
}

export function clearWebSessionToken() {
  try { localStorage.removeItem(WEB_TOKEN_KEY) } catch { /* ignore */ }
}

export function webAuthHeaders() {
  const tok = getWebSessionToken()
  return tok ? { Authorization: 'Bearer ' + tok } : {}
}
