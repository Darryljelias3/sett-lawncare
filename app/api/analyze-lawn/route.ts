import { NextRequest, NextResponse } from 'next/server'

// Both keys are read server-side only.
// NEXT_PUBLIC_ vars ARE accessible in route handlers — they just also get
// bundled into the client. GEMINI_API_KEY has no prefix so it is server-only.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY
const MAPS_KEY       = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY
const TIMEOUT_MS     = 30_000

const PROMPT =
  'This is an aerial satellite image of a single residential property with a green polygon outline marking the exact parcel boundary. ' +
  'ONLY analyze the area INSIDE the green polygon boundary. ' +
  'Do not include neighboring properties, streets, or anything outside the outlined parcel. ' +
  'Inside the parcel boundary, identify only actual grass or turf (bright or dark green vegetation at ground level). ' +
  'Do NOT count: swimming pools, water features (blue areas), rooftops, driveways, sidewalks, patios, decks, dirt, gravel, or decorative rock as lawn. ' +
  'For tree canopies: if a tree canopy is surrounded by lawn areas, count the ground beneath it as lawn since grass likely grows underneath and a lawn care professional would mow it. ' +
  'Only exclude tree canopies from lawn if they are in a dense wooded area, a natural forest buffer, or clearly a non-maintained area. ' +
  'Standalone ornamental trees in a yard should have their ground area counted as lawn. ' +
  'The goal is to estimate the total area a lawn care professional would need to mow, which includes grass under trees. ' +
  'Return only a JSON object with no markdown: { "lawnPct": number, "hardscapePct": number } ' +
  'where lawnPct is the percentage of grass inside the parcel boundary and hardscapePct is everything else.'

export async function POST(req: NextRequest) {
  // ── Validate server config ─────────────────────────────────────────────────

  if (!GEMINI_API_KEY) {
    console.error('[analyze-lawn] GEMINI_API_KEY is not set')
    return NextResponse.json({ error: 'AI analysis is not configured on this server' }, { status: 503 })
  }
  if (!MAPS_KEY) {
    console.error('[analyze-lawn] NEXT_PUBLIC_GOOGLE_MAPS_KEY is not set')
    return NextResponse.json({ error: 'Google Maps key is not configured on this server' }, { status: 503 })
  }

  // ── Parse request body ─────────────────────────────────────────────────────

  let lat: number, lng: number
  let bounds: { lat: number; lng: number }[]
  let totalSqft: number

  try {
    const body = await req.json()
    lat       = body.lat
    lng       = body.lng
    bounds    = body.bounds
    totalSqft = body.totalSqft
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  if (typeof lat !== 'number' || typeof lng !== 'number' || !Array.isArray(bounds) || bounds.length < 3 || !totalSqft) {
    return NextResponse.json({ error: 'Missing or invalid fields: lat, lng, bounds, totalSqft required' }, { status: 400 })
  }

  // ── Build Static Maps URL with closed green boundary overlay ──────────────
  //
  // Close the path by repeating the first point at the end so the polygon
  // outline is fully drawn. Weight 3 makes the green border clearly visible.

  const closedBounds = [...bounds, bounds[0]]
  const pointList    = closedBounds.map((p) => `${p.lat},${p.lng}`).join('|')
  const pathParam    = `fillcolor:0x16a34a40|color:0x16a34aFF|weight:3|${pointList}`

  const staticUrl =
    `https://maps.googleapis.com/maps/api/staticmap` +
    `?center=${lat},${lng}&zoom=19&size=640x640&maptype=satellite` +
    `&path=${encodeURIComponent(pathParam)}&key=${MAPS_KEY}`

  console.log('[analyze-lawn] → fetching satellite image from Static Maps')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    // ── Step 1: fetch the satellite image ────────────────────────────────────

    const imgRes = await fetch(staticUrl, { signal: controller.signal })
    console.log(`[analyze-lawn] ← Static Maps HTTP ${imgRes.status}`)

    if (!imgRes.ok) {
      clearTimeout(timer)
      const errBody = await imgRes.text().catch(() => '')
      console.error(`[analyze-lawn] Static Maps error: ${imgRes.status} — ${errBody}`)
      return NextResponse.json(
        { error: `Static Maps returned ${imgRes.status}`, detail: errBody },
        { status: 502 },
      )
    }

    const imgBuffer  = await imgRes.arrayBuffer()
    const imageBase64 = Buffer.from(imgBuffer).toString('base64')
    const mimeType   = imgRes.headers.get('content-type') ?? 'image/png'
    console.log(`[analyze-lawn] image captured — ${Math.round(imageBase64.length / 1024)} KB base64, type: ${mimeType}`)

    // ── Step 2: call Gemini 1.5 Flash ─────────────────────────────────────────

    const geminiUrl =
      `https://generativelanguage.googleapis.com/v1beta/models/` +
      `gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`

    console.log('[analyze-lawn] → calling Gemini 2.5 Flash')

    const geminiRes = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { inlineData: { mimeType, data: imageBase64 } },
            { text: PROMPT },
          ],
        }],
      }),
      signal: controller.signal,
    })
    clearTimeout(timer)

    console.log(`[analyze-lawn] ← Gemini HTTP ${geminiRes.status}`)

    if (!geminiRes.ok) {
      const errBody = await geminiRes.text().catch(() => '')
      console.error(`[analyze-lawn] Gemini error ${geminiRes.status}: ${errBody}`)
      return NextResponse.json(
        { error: `Gemini returned ${geminiRes.status}`, detail: errBody },
        { status: geminiRes.status },
      )
    }

    const geminiData = await geminiRes.json()
    const rawText: string = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? ''
    console.log(`[analyze-lawn] Gemini raw text: "${rawText}"`)

    // ── Step 3: parse the JSON from Gemini's reply ───────────────────────────
    //
    // Gemini sometimes wraps JSON in markdown code fences, so we extract the
    // first {...} block from the text rather than parsing the whole string.

    const jsonMatch = rawText.match(/\{[\s\S]*?\}/)
    if (!jsonMatch) {
      console.error('[analyze-lawn] Could not find JSON object in Gemini response')
      return NextResponse.json(
        { error: 'Unexpected Gemini response format', detail: rawText },
        { status: 502 },
      )
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(jsonMatch[0])
    } catch {
      console.error('[analyze-lawn] JSON.parse failed on:', jsonMatch[0])
      return NextResponse.json(
        { error: 'Could not parse JSON from Gemini response', detail: jsonMatch[0] },
        { status: 502 },
      )
    }

    // Accept both camelCase and snake_case keys defensively
    const rawLawnPct = parsed.lawnPct ?? parsed.lawn_pct ?? parsed.lawn ?? 70
    const lawnPct       = Math.round(Math.min(100, Math.max(0, Number(rawLawnPct))))
    const hardscapePct  = 100 - lawnPct
    const lawnSqft      = Math.round(totalSqft * (lawnPct / 100))

    console.log(`[analyze-lawn] ✓ lawnPct=${lawnPct}% hardscapePct=${hardscapePct}% lawnSqft=${lawnSqft}`)

    return NextResponse.json({ lawnPct, hardscapePct, lawnSqft })

  } catch (err) {
    clearTimeout(timer)
    const isTimeout = (err as { name?: string }).name === 'AbortError'
    console.error(`[analyze-lawn] ${isTimeout ? 'timed out' : 'threw'}:`, err)
    return NextResponse.json(
      { error: isTimeout ? 'Analysis timed out' : 'Analysis failed' },
      { status: 502 },
    )
  }
}
