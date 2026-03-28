import { NextRequest, NextResponse } from 'next/server'

// REGRID_API_KEY is server-only (no NEXT_PUBLIC_ prefix) so it is never
// included in the browser bundle.  The client calls this route at
// /api/regrid?address=... and never touches the key directly.

const REGRID_API_KEY = process.env.REGRID_API_KEY
const REGRID_TIMEOUT_MS = 15_000

export async function GET(req: NextRequest) {
  // ── Validate inputs ────────────────────────────────────────────────────────

  const address = req.nextUrl.searchParams.get('address')

  if (!address?.trim()) {
    return NextResponse.json(
      { error: 'Missing required query parameter: address' },
      { status: 400 },
    )
  }

  if (!REGRID_API_KEY) {
    console.error('[/api/regrid] REGRID_API_KEY env var is not set')
    return NextResponse.json(
      { error: 'Parcel lookup is not configured on this server' },
      { status: 503 },
    )
  }

  // ── Log token shape so we can confirm what is being read from env ──────────
  // Prints the first 12 chars (enough to confirm the JWT header) and length,
  // never the full token.
  console.log(
    `[/api/regrid] token prefix="${REGRID_API_KEY.slice(0, 12)}…" length=${REGRID_API_KEY.length}`,
  )

  // ── Build both auth variants and try them in order ─────────────────────────
  //
  // Regrid API v2 docs specify Authorization: Bearer <token>.
  // Some sandbox/trial accounts also accept ?token= as a query param.
  // We try the Bearer header first (correct for v2), then fall back to the
  // query-param form so we can see in the logs which one Regrid accepts.

  const BASE = 'https://app.regrid.com/api/v2/parcels/address'
  const encodedAddress = encodeURIComponent(address)

  const attempts: { label: string; url: string; headers: Record<string, string> }[] = [
    {
      label: 'Bearer header (v2)',
      url: `${BASE}?query=${encodedAddress}`,
      headers: { Authorization: `Bearer ${REGRID_API_KEY}` },
    },
    {
      label: 'token query param (legacy)',
      url: `${BASE}?query=${encodedAddress}&token=${REGRID_API_KEY}`,
      headers: {},
    },
  ]

  for (const attempt of attempts) {
    // Log the full URL and every request header (token value redacted)
    const redactedUrl = attempt.url.replace(REGRID_API_KEY, '<redacted>')
    const redactedHeaders = Object.fromEntries(
      Object.entries(attempt.headers).map(([k, v]) => [
        k,
        v.replace(REGRID_API_KEY, '<redacted>'),
      ]),
    )
    console.log(`[/api/regrid] → attempt "${attempt.label}"`)
    console.log(`[/api/regrid]   URL:     ${redactedUrl}`)
    console.log(`[/api/regrid]   headers: ${JSON.stringify(redactedHeaders)}`)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REGRID_TIMEOUT_MS)

    try {
      const upstream = await fetch(attempt.url, {
        headers: attempt.headers,
        signal: controller.signal,
      })
      clearTimeout(timer)

      console.log(`[/api/regrid] ← HTTP ${upstream.status} ${upstream.statusText} (${attempt.label})`)

      if (upstream.status === 401) {
        // Auth failed — log Regrid's error body and try the next auth variant
        const body = await upstream.text().catch(() => '')
        console.warn(`[/api/regrid] 401 body: ${body}`)
        continue
      }

      if (!upstream.ok) {
        const body = await upstream.text().catch(() => '')
        console.error(`[/api/regrid] ${upstream.status} body: ${body}`)
        return NextResponse.json(
          { error: `Regrid returned ${upstream.status}`, detail: body },
          { status: upstream.status },
        )
      }

      // Success — log which auth variant worked, then dump the full body
      console.log(`[/api/regrid] ✓ auth succeeded with "${attempt.label}"`)
      const data = await upstream.json()
      console.log('[/api/regrid] raw Regrid response top-level keys:', Object.keys(data))
      console.log('[/api/regrid] raw Regrid response:', JSON.stringify(data, null, 2))

      // ── Buildings probe (logging only — does not affect the response) ────────
      // Re-use the same auth headers that just succeeded for the parcel call.
      // Capped at 8 s so a slow/blocked endpoint never delays the parcel reply.
      void (async () => {
        const buildingsUrl =
          `https://app.regrid.com/api/v2/buildings/address` +
          `?query=${encodedAddress}` +
          (attempt.headers.Authorization ? '' : `&token=${REGRID_API_KEY}`)

        const redactedBuildingsUrl = buildingsUrl.replace(REGRID_API_KEY ?? '', '<redacted>')
        console.log(`[/api/regrid] [buildings] → GET ${redactedBuildingsUrl}`)
        console.log(`[/api/regrid] [buildings]   headers: ${JSON.stringify(
          Object.fromEntries(
            Object.entries(attempt.headers).map(([k, v]) => [k, v.replace(REGRID_API_KEY ?? '', '<redacted>')]),
          ),
        )}`)

        const bController = new AbortController()
        const bTimer = setTimeout(() => bController.abort(), 8_000)
        try {
          const bRes = await fetch(buildingsUrl, {
            headers: attempt.headers,
            signal: bController.signal,
          })
          clearTimeout(bTimer)
          console.log(`[/api/regrid] [buildings] ← HTTP ${bRes.status} ${bRes.statusText}`)
          const bText = await bRes.text()
          try {
            const bJson = JSON.parse(bText)
            console.log('[/api/regrid] [buildings] top-level keys:', Object.keys(bJson))
            console.log('[/api/regrid] [buildings] raw response:', JSON.stringify(bJson, null, 2))
          } catch {
            console.log('[/api/regrid] [buildings] raw response (non-JSON):', bText)
          }
        } catch (bErr) {
          clearTimeout(bTimer)
          const isAbort = (bErr as { name?: string }).name === 'AbortError'
          console.log(`[/api/regrid] [buildings] ${isAbort ? 'timed out' : 'fetch error'}:`, bErr)
        }
      })()

      return NextResponse.json(data)

    } catch (err) {
      clearTimeout(timer)
      const isTimeout = (err as { name?: string }).name === 'AbortError'
      console.error(
        `[/api/regrid] ${isTimeout ? 'timed out' : 'fetch error'} on "${attempt.label}":`,
        err,
      )
      // Don't continue to next attempt on network errors — something is wrong upstream
      return NextResponse.json(
        { error: isTimeout ? 'Regrid request timed out' : 'Failed to reach Regrid' },
        { status: 502 },
      )
    }
  }

  // Both auth variants returned 401
  console.error('[/api/regrid] ✗ all auth variants returned 401 — check REGRID_API_KEY value and account plan')
  return NextResponse.json(
    { error: 'Regrid authentication failed with all auth methods (401)' },
    { status: 401 },
  )
}
