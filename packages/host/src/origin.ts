// Cross-site request forgery guard for cookie-authenticated writes. SameSite=Lax is not enough:
// open-compute serves every Worker as `<name>.<account>.localhost`, so sibling Workers are
// same-site and their pages could post to this one with its cookies. A write is accepted only
// from this app's own origin.

/**
 * Why a cookie-authenticated, state-changing request must be refused, or null. Accepted when
 * `Sec-Fetch-Site` is `same-origin` or `none` (typed by the user); when the browser sends no
 * `Sec-Fetch-Site`, only when `Origin` is the public URL's origin.
 */
export function crossOriginProblem(req: Request, publicUrl: string): string | null {
  const site = req.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin' || site === 'none' ? null : `A ${site} request.`;
  const origin = req.headers.get('origin');
  let own: string | null = null;
  try {
    own = new URL(publicUrl).origin;
  } catch {}
  return origin && origin === own ? null : 'The request does not come from this app.';
}

/** The 403 answer to a refused cross-origin request. */
export const crossOriginResponse = (): Response =>
  Response.json(
    { ok: false, error: { code: 'forbidden', message: 'Cross-origin request refused.' } },
    { status: 403 },
  );
