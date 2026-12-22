import { fromOwnPage } from "#core/request-origin.mjs"

/**
 * Only the dashboard's own pages may change something. This runs before every
 * route, so also before the ones a layer on top of this app adds.
 *
 * A route that another page is meant to call goes in `ui.crossSitePaths`
 * (["/api/open-space"]) and has to check its caller itself.
 */
export default defineEventHandler((event) => {
  if (fromOwnPage({ method: event.method, headers: getHeaders(event) as Record<string, string> })) return
  if ((ctx().config.ui?.crossSitePaths ?? []).includes(getRequestURL(event).pathname)) return
  throw createError({ statusCode: 403, statusMessage: "origin not allowed" })
})
