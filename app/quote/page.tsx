'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronLeft, CheckCircle2, Leaf, MapPin, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { createClient } from '@/lib/supabase/client'
import { fetchPricing, calculateQuote } from '@/lib/pricing'
import { DEFAULT_PRICING, type PricingConfig } from '@/types/supabase'
import { cn } from '@/lib/utils'

// ── Types ─────────────────────────────────────────────────────────────────────

type Step = 'address' | 'manual' | 'map' | 'draw' | 'quote' | 'form' | 'confirmed'

/** Progress of the automatic building-footprint lookup + AI lawn analysis */
type BoundaryState = 'idle' | 'detecting' | 'found' | 'analyzing' | 'analyzed' | 'none'

interface AddOns {
  edging: boolean
  blowing: boolean
  weedEating: boolean
}

// ── Module-level Maps loader (singleton promise prevents duplicate loads) ─────

const MAPS_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY

let mapsPromise: Promise<void> | null = null

const MAPS_LOAD_TIMEOUT_MS = 10_000
const GEOCODE_TIMEOUT_MS   =  8_000
const REGRID_TIMEOUT_MS    = 15_000

function loadMaps(key: string): Promise<void> {
  // Already loaded
  if (typeof google !== 'undefined' && google.maps?.geometry) return Promise.resolve()
  // Re-use an in-flight load
  if (mapsPromise) return mapsPromise

  mapsPromise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      mapsPromise = null
      reject(new Error('Google Maps load timed out'))
    }, MAPS_LOAD_TIMEOUT_MS)

    const script = document.createElement('script')
    script.src = `https://maps.googleapis.com/maps/api/js?key=${key}&libraries=drawing,geometry&v=weekly`
    script.async = true
    script.defer = true
    script.onload  = () => { clearTimeout(timer); resolve() }
    script.onerror = () => {
      clearTimeout(timer)
      mapsPromise = null
      reject(new Error('Google Maps failed to load'))
    }
    document.head.appendChild(script)
  })

  return mapsPromise
}

/** Promisified geocoder with a hard timeout. Resolves null on failure/timeout. */
function geocodeAddress(address: string): Promise<google.maps.GeocoderResult | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), GEOCODE_TIMEOUT_MS)
    new google.maps.Geocoder().geocode({ address }, (results, status) => {
      clearTimeout(timer)
      resolve(status === google.maps.GeocoderStatus.OK && results?.length ? results[0] : null)
    })
  })
}

// ── Geometry helpers ──────────────────────────────────────────────────────────

function m2ToSqft(m2: number) {
  return Math.round(m2 * 10.7639)
}

/**
 * Returns a zoom-adaptive snap radius in metres so that the snap zone
 * is always SNAP_PX pixels wide regardless of how far the user is zoomed in.
 */
const SNAP_PX = 22

function snapRadiusMetres(map: google.maps.Map, lat: number): number {
  const zoom = map.getZoom() ?? 19
  // metres-per-pixel at the given latitude and zoom level
  const mpp = (156_543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom)
  return mpp * SNAP_PX
}

// ── Regrid Parcel API — property boundary detection ──────────────────────────
//
// The browser calls our own Next.js proxy route (/api/regrid) which holds the
// secret key server-side.  The proxy forwards the request to Regrid and returns
// the GeoJSON FeatureCollection unchanged.  We extract features[0].geometry and
// convert it to google.maps.LatLngLiteral[].
//
// On any error (proxy unreachable, Regrid error, empty FeatureCollection, timeout)
// the function returns null and the UI falls back silently to manual drawing.

// GeoJSON coordinates are [longitude, latitude]; flip them for Google Maps.
function geoJsonCoordToLatLng([lo, la]: number[]): google.maps.LatLngLiteral {
  return { lat: la, lng: lo }
}

interface RegridFeature {
  geometry: {
    type: 'Polygon' | 'MultiPolygon'
    // Polygon:      coordinates[outerRing][pointIndex][lngLat]
    // MultiPolygon: coordinates[polygonIndex][ringIndex][pointIndex][lngLat]
    coordinates: number[][][] | number[][][][]
  } | null
}

interface RegridFeatureCollection {
  parcels: {
    type: string
    features: RegridFeature[]
  }
}

/**
 * Fetch the cadastral parcel boundary for `address` via the /api/regrid proxy.
 *
 * Returns the outer ring of the first matched parcel as an array of
 * google.maps.LatLngLiteral, or null if no parcel is found / an error occurs.
 */
async function fetchRegridParcel(
  address: string,
): Promise<google.maps.LatLngLiteral[] | null> {
  const url = `/api/regrid?address=${encodeURIComponent(address)}`

  console.log('[Parcel] → GET', url)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REGRID_TIMEOUT_MS)

  try {
    const res = await fetch(url, { signal: controller.signal })
    clearTimeout(timer)

    console.log(`[Parcel] ← HTTP ${res.status} ${res.statusText}`)

    if (!res.ok) {
      // Try to surface any error body Regrid sends back
      const errText = await res.text().catch(() => '(could not read body)')
      console.log('[Parcel] ✗ non-2xx — response body:', errText)
      return null
    }

    const json: RegridFeatureCollection = await res.json()
    console.log('[Parcel] raw JSON top-level keys:', Object.keys(json))
    console.log('[Parcel] raw JSON:', JSON.stringify(json, null, 2))

    const features = json.parcels?.features
    if (!features?.length) {
      console.log('[Parcel] ✗ json.parcels.features is empty or missing — top-level keys:', Object.keys(json))
      return null
    }

    console.log(`[Parcel] features.length=${features.length}  feature[0].geometry.type=${features[0].geometry?.type}`)

    const geo = features[0].geometry
    if (!geo) {
      console.log('[Parcel] ✗ feature[0].geometry is null')
      return null
    }

    let outerRing: number[][]

    if (geo.type === 'Polygon') {
      outerRing = (geo.coordinates as number[][][])[0]
      console.log(`[Parcel] Polygon outer ring — ${outerRing.length} points`)
    } else if (geo.type === 'MultiPolygon') {
      outerRing = (geo.coordinates as number[][][][])[0][0]
      console.log(`[Parcel] MultiPolygon — took first polygon outer ring, ${outerRing.length} points`)
    } else {
      console.log(`[Parcel] ✗ unexpected geometry type: "${(geo as { type: string }).type}"`)
      return null
    }

    const coords = outerRing.map(geoJsonCoordToLatLng)

    if (coords.length < 3) {
      console.log(`[Parcel] ✗ outer ring has only ${coords.length} vertices (need ≥ 3)`)
      return null
    }

    console.log(`[Parcel] ✓ success — ${coords.length} vertices, first point:`, coords[0])
    return coords

  } catch (err) {
    clearTimeout(timer)
    if ((err as { name?: string }).name === 'AbortError') {
      console.log(`[Parcel] ✗ request timed out after ${REGRID_TIMEOUT_MS} ms`)
    } else {
      console.log('[Parcel] ✗ fetch threw:', err)
    }
    return null
  }
}

// ── Gemini AI lawn-area analysis ─────────────────────────────────────────────
//
// The server-side /api/analyze-lawn route handles everything: it receives the
// parcel centre + boundary coords, fetches the satellite image from Static Maps,
// and calls Gemini 1.5 Flash. The client only sends a small JSON payload.

interface AiResult {
  lawnPct: number
  hardscapePct: number
  lawnSqft: number
}

/**
 * Asks the server to analyse the satellite image of the detected parcel and
 * return what percentage + sq ft is lawn vs hardscape. Returns null on error.
 */
async function callAnalyzeLawn(
  lat: number,
  lng: number,
  bounds: google.maps.LatLngLiteral[],
  totalSqft: number,
): Promise<AiResult | null> {
  try {
    console.log('[AI] → POST /api/analyze-lawn')
    const res = await fetch('/api/analyze-lawn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat, lng, bounds, totalSqft }),
    })
    console.log(`[AI] ← HTTP ${res.status}`)
    if (!res.ok) {
      console.warn('[AI] analyze-lawn error:', await res.text().catch(() => ''))
      return null
    }
    const data: AiResult = await res.json()
    if (typeof data.lawnPct !== 'number') { console.warn('[AI] unexpected shape:', data); return null }
    console.log(`[AI] ✓ lawnPct=${data.lawnPct}% lawnSqft=${data.lawnSqft}`)
    return data
  } catch (err) {
    console.warn('[AI] callAnalyzeLawn threw:', err)
    return null
  }
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function QuotePage() {
  const [step, setStep] = useState<Step>('address')
  const [address, setAddress] = useState('')
  const [sqft, setSqft] = useState(0)
  const [liveSqft, setLiveSqft] = useState(0)
  const [manualSqft, setManualSqft] = useState('')
  const [addOns, setAddOns] = useState<AddOns>({ edging: false, blowing: false, weedEating: false })
  const [pricing, setPricing] = useState<PricingConfig>(DEFAULT_PRICING)
  const [mapReady, setMapReady] = useState(false)
  const [mapError, setMapError] = useState('')
  const [snapReady, setSnapReady] = useState(false)
  const [boundaryState, setBoundaryState] = useState<BoundaryState>('idle')
  const [autoSqft, setAutoSqft] = useState(0)           // total parcel sq ft from Regrid
  const [aiResult, setAiResult] = useState<AiResult | null>(null)  // Gemini analysis result
  const [isManualBoundary, setIsManualBoundary] = useState(false)  // true when user drew the polygon
  const [formData, setFormData] = useState({ name: '', phone: '', email: '' })
  const [submitting, setSubmitting] = useState(false)
  const [confirmedName, setConfirmedName] = useState('')

  const mapDivRef = useRef<HTMLDivElement>(null)
  const gMapRef = useRef<google.maps.Map | null>(null)
  const polyRef = useRef<google.maps.Polygon | null>(null)
  const autoPolyRef = useRef<google.maps.Polygon | null>(null)
  const dotsRef = useRef<google.maps.Marker[]>([])
  const vertsRef = useRef<google.maps.LatLng[]>([])
  const clickListenerRef = useRef<google.maps.MapsEventListener | null>(null)

  // ── Pricing ────────────────────────────────────────────────────────────────

  useEffect(() => {
    fetchPricing().then(setPricing)
  }, [])

  // ── Map initialisation (fires when step becomes 'map') ─────────────────────

  useEffect(() => {
    if (step !== 'map' || !address || !MAPS_KEY) return
    let cancelled = false

    ;(async () => {
      try {
        await loadMaps(MAPS_KEY)
      } catch {
        if (cancelled) return
        setMapError('Could not load Google Maps. Enter your square footage below.')
        setStep('manual')
        return
      }

      if (cancelled || !mapDivRef.current) return

      const result = await geocodeAddress(address)

      if (cancelled) return
      if (!result) {
        setMapError('Address not found. Enter your square footage below.')
        setStep('manual')
        return
      }

      const map = new google.maps.Map(mapDivRef.current!, {
        center: result.geometry.location,
        zoom: 19,
        mapTypeId: google.maps.MapTypeId.SATELLITE,
        tilt: 0,
        disableDefaultUI: true,
        gestureHandling: 'greedy',
        keyboardShortcuts: false,
        clickableIcons: false,
      })

      gMapRef.current = map
      if (cancelled) return
      setMapReady(true)

      // ── Auto-detect cadastral parcel via Regrid ───────────────────────────
      setIsManualBoundary(false)
      setBoundaryState('detecting')

      const footprint = await fetchRegridParcel(address)
      if (cancelled) return

      if (footprint && footprint.length >= 3) {
        // Draw the auto-detected outline in green
        const path = footprint.map((c) => new google.maps.LatLng(c.lat, c.lng))
        autoPolyRef.current = new google.maps.Polygon({
          paths: path,
          map,
          strokeColor: '#16a34a',
          strokeOpacity: 0.9,
          strokeWeight: 2.5,
          fillColor: '#16a34a',
          fillOpacity: 0.22,
          clickable: false,
          zIndex: 0,
        })

        const area = google.maps.geometry.spherical.computeArea(path)
        const detected = m2ToSqft(area)
        setAutoSqft(detected)

        // Kick off Gemini AI lawn analysis (server handles image capture)
        setBoundaryState('analyzing')
        const centerLat = result.geometry.location.lat()
        const centerLng = result.geometry.location.lng()
        callAnalyzeLawn(centerLat, centerLng, footprint, detected).then((result) => {
          if (cancelled) return
          if (result !== null) {
            setAiResult(result)
            setBoundaryState('analyzed')
          } else {
            setBoundaryState('found')
          }
        })
      } else {
        setBoundaryState('none')
      }
    })()

    return () => {
      cancelled = true
    }
  }, [step, address])

  // ── Drawing helpers ────────────────────────────────────────────────────────

  const clearDrawing = useCallback(() => {
    if (polyRef.current) {
      polyRef.current.setMap(null)
      polyRef.current = null
    }
    dotsRef.current.forEach((d) => d.setMap(null))
    dotsRef.current = []
    vertsRef.current = []
    setLiveSqft(0)
    setSnapReady(false)
    if (clickListenerRef.current) {
      google.maps.event.removeListener(clickListenerRef.current)
      clickListenerRef.current = null
    }
  }, [])

  const finishDrawing = useCallback(() => {
    if (clickListenerRef.current) {
      google.maps.event.removeListener(clickListenerRef.current)
      clickListenerRef.current = null
    }
    const verts = vertsRef.current
    if (verts.length < 3) return
    const area = google.maps.geometry.spherical.computeArea(verts)
    const computed = m2ToSqft(area)
    setLiveSqft(computed)
    setSnapReady(false)

    // Compute polygon centroid (arithmetic mean of vertices — accurate enough for
    // residential lots) and collect vertex list for the AI satellite analysis.
    const lats = verts.map((v) => v.lat())
    const lngs = verts.map((v) => v.lng())
    const centerLat = lats.reduce((a, b) => a + b, 0) / lats.length
    const centerLng = lngs.reduce((a, b) => a + b, 0) / lngs.length
    const polyBounds = verts.map((v) => ({ lat: v.lat(), lng: v.lng() }))

    // Kick off AI analysis while staying on the 'draw' step so the map
    // useEffect is never re-triggered. The draw step JSX renders the spinner
    // and result card based on boundaryState instead of changing the step.
    setAutoSqft(computed)
    setIsManualBoundary(true)
    setBoundaryState('analyzing')

    callAnalyzeLawn(centerLat, centerLng, polyBounds, computed).then((result) => {
      if (result !== null) {
        setAiResult(result)
        setBoundaryState('analyzed')
      } else {
        // AI failed — fall back to the raw drawn area
        setBoundaryState('found')
      }
    })
  }, [])

  const startDrawing = useCallback(() => {
    const map = gMapRef.current
    if (!map) return

    // Remove the auto-detected outline so the user starts fresh
    if (autoPolyRef.current) {
      autoPolyRef.current.setMap(null)
      autoPolyRef.current = null
    }
    clearDrawing()

    clickListenerRef.current = map.addListener(
      'click',
      (e: google.maps.MapMouseEvent) => {
        if (!e.latLng) return
        const verts = vertsRef.current

        // ── Snap-to-close: clicking near the first vertex closes the polygon ──
        if (verts.length >= 3) {
          const radius = snapRadiusMetres(map, verts[0].lat())
          const dist = google.maps.geometry.spherical.computeDistanceBetween(
            e.latLng,
            verts[0],
          )
          if (dist <= radius) {
            finishDrawing()
            return
          }
        }

        // ── Normal: add a new vertex ───────────────────────────────────────
        verts.push(e.latLng)

        // Small dot at each vertex
        const isFirst = verts.length === 1
        const dot = new google.maps.Marker({
          position: e.latLng,
          map,
          clickable: false,
          zIndex: isFirst ? 10 : 1,
          icon: {
            path: google.maps.SymbolPath.CIRCLE,
            scale: isFirst ? 7 : 5,
            fillColor: isFirst ? '#ffffff' : '#16a34a',
            fillOpacity: 1,
            strokeColor: '#16a34a',
            strokeWeight: 2.5,
          },
        })
        dotsRef.current.push(dot)

        if (verts.length < 2) return

        // Update or create the live polygon overlay
        if (polyRef.current) {
          polyRef.current.setPath(verts)
        } else {
          polyRef.current = new google.maps.Polygon({
            paths: verts,
            map,
            strokeColor: '#16a34a',
            strokeOpacity: 1,
            strokeWeight: 2.5,
            fillColor: '#16a34a',
            fillOpacity: 0.18,
            clickable: false,
            zIndex: 0,
          })
        }

        // Live area
        if (verts.length >= 3) {
          const area = google.maps.geometry.spherical.computeArea(verts)
          setLiveSqft(m2ToSqft(area))
          setSnapReady(true)
        }
      },
    )
  }, [clearDrawing, finishDrawing])

  // ── Lead submit ────────────────────────────────────────────────────────────

  const handleLeadSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmitting(true)

    const { total } = calculateQuote(sqft, addOns, pricing)
    const addOnLabels: string[] = []
    if (addOns.edging) addOnLabels.push('Edging')
    if (addOns.blowing) addOnLabels.push('Cleanup')
    if (addOns.weedEating) addOnLabels.push('Weed Eating')

    await createClient().from('clients').insert({
      name: formData.name,
      phone: formData.phone,
      email: formData.email,
      address,
      sqft,
      estimated_rate: parseFloat(total.toFixed(2)),
      status: 'new',
      add_ons: addOnLabels,
    })

    setConfirmedName(formData.name.split(' ')[0])
    setSubmitting(false)
    setStep('confirmed')
  }

  // ── Derived ────────────────────────────────────────────────────────────────

  const quote = calculateQuote(sqft, addOns, pricing)
  const mapVisible = ['map', 'draw', 'quote', 'form'].includes(step)

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div className="relative h-screen w-full overflow-x-hidden bg-white">

      {/* ── Map layer — always in DOM so Google Maps keeps its canvas ── */}
      <div
        ref={mapDivRef}
        className={cn('absolute inset-0 z-0', !mapVisible && 'invisible pointer-events-none')}
      />

      {/* ════════════════════════════════════════════
          STEP 1 — Address input
      ════════════════════════════════════════════ */}
      {step === 'address' && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center px-4 bg-white">
          <div className="flex items-center gap-2.5 mb-10">
            <Leaf className="h-7 w-7 text-green-700" />
            <span className="text-3xl font-bold tracking-tight">Sett.</span>
          </div>

          <form
            className="w-full max-w-md space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (!address.trim()) return
              setStep(MAPS_KEY ? 'map' : 'manual')
            }}
          >
            <Input
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="Enter your property address"
              className="h-12 text-base"
              autoFocus
            />
            <Button
              type="submit"
              className="w-full h-12 bg-green-700 hover:bg-green-800 text-white text-base font-medium"
            >
              Get My Quote
            </Button>
          </form>
        </div>
      )}

      {/* ════════════════════════════════════════════
          STEP 1b — Manual sq ft fallback
          (no API key, or geocoding failed)
      ════════════════════════════════════════════ */}
      {step === 'manual' && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center px-4 bg-white">
          <div className="flex items-center gap-2.5 mb-4">
            <Leaf className="h-7 w-7 text-green-700" />
            <span className="text-3xl font-bold tracking-tight">Sett.</span>
          </div>

          {mapError && (
            <p className="text-sm text-amber-600 mb-6 text-center max-w-xs">{mapError}</p>
          )}

          <div className="w-full max-w-md space-y-4">
            <div className="space-y-2">
              <Label htmlFor="manual-sqft" className="text-base font-medium">
                Approximate lawn size
              </Label>
              <div className="relative">
                <Input
                  id="manual-sqft"
                  type="number"
                  min="1"
                  value={manualSqft}
                  onChange={(e) => setManualSqft(e.target.value)}
                  placeholder="e.g. 2500"
                  className="h-12 text-base pr-16"
                  autoFocus
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                  sq ft
                </span>
              </div>
            </div>

            <Button
              className="w-full h-12 bg-green-700 hover:bg-green-800 text-white text-base font-medium"
              onClick={() => {
                const val = parseInt(manualSqft)
                if (val > 0) {
                  setSqft(val)
                  setStep('quote')
                }
              }}
            >
              Calculate Quote
            </Button>
          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════
          STEP 2 — Map loaded, satellite centred
      ════════════════════════════════════════════ */}
      {step === 'map' && (
        <div className="absolute top-5 left-1/2 -translate-x-1/2 z-10 w-[90vw] max-w-sm">
          <div className="bg-white/95 backdrop-blur-sm rounded-2xl shadow-xl px-5 py-5 space-y-3">

            {/* ── State 1: map still loading ── */}
            {!mapReady && (
              <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
                <span className="h-4 w-4 border-2 border-green-700 border-t-transparent rounded-full animate-spin inline-block shrink-0" />
                Locating your property…
              </div>
            )}

            {/* ── State 2: map ready, Overpass query in flight ── */}
            {mapReady && boundaryState === 'detecting' && (
              <>
                <div className="flex items-start gap-2">
                  <MapPin className="h-4 w-4 text-green-700 mt-0.5 shrink-0" />
                  <p className="text-sm font-medium leading-snug">{address}</p>
                </div>
                <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
                  <span className="h-4 w-4 border-2 border-green-700 border-t-transparent rounded-full animate-spin inline-block shrink-0" />
                  Detecting property outline…
                </div>
              </>
            )}

            {/* ── State 3: Gemini AI analysis in flight ── */}
            {mapReady && boundaryState === 'analyzing' && (
              <>
                <div className="flex items-start gap-2">
                  <MapPin className="h-4 w-4 text-green-700 mt-0.5 shrink-0" />
                  <p className="text-sm font-medium leading-snug">{address}</p>
                </div>
                <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
                  <span className="h-4 w-4 border-2 border-green-700 border-t-transparent rounded-full animate-spin inline-block shrink-0" />
                  Analyzing lawn area…
                </div>
              </>
            )}

            {/* ── State 4: AI analysis complete ── */}
            {mapReady && boundaryState === 'analyzed' && aiResult !== null && (
              <>
                <div className="flex items-start gap-2">
                  <MapPin className="h-4 w-4 text-green-700 mt-0.5 shrink-0" />
                  <p className="text-sm font-medium leading-snug">{address}</p>
                </div>
                <div className="bg-green-50 rounded-xl px-3 py-2.5 space-y-1">
                  <p className="text-xs text-green-800 font-medium">
                    {isManualBoundary ? 'AI adjusted lawn area' : 'AI detected lawn area'}
                  </p>
                  <p className="text-2xl font-bold tabular-nums text-green-900 leading-none">
                    {aiResult.lawnSqft.toLocaleString()}
                    <span className="text-sm font-normal text-green-700 ml-1">sq ft</span>
                  </p>
                  <p className="text-xs text-green-700">
                    {aiResult.lawnPct}% lawn · {aiResult.hardscapePct}% hardscape
                    <span className="text-green-600"> · {autoSqft.toLocaleString()} sq ft total</span>
                  </p>
                </div>
                <Button
                  className="w-full bg-green-700 hover:bg-green-800 text-white"
                  onClick={() => {
                    setSqft(aiResult.lawnSqft)
                    setLiveSqft(aiResult.lawnSqft)
                    setStep('quote')
                  }}
                >
                  Use This Area
                </Button>
                <button
                  className="w-full text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                  onClick={() => { setBoundaryState('none'); setStep('draw'); startDrawing() }}
                >
                  Draw manually instead
                </button>
              </>
            )}

            {/* ── State 5: footprint found (no AI, or AI skipped) ── */}
            {mapReady && boundaryState === 'found' && (
              <>
                <div className="flex items-start gap-2">
                  <MapPin className="h-4 w-4 text-green-700 mt-0.5 shrink-0" />
                  <p className="text-sm font-medium leading-snug">{address}</p>
                </div>
                <div className="flex items-center justify-between bg-green-50 rounded-xl px-3 py-2.5">
                  <div>
                    <p className="text-xs text-green-800 font-medium mb-0.5">Property outline detected</p>
                    <p className="text-2xl font-bold tabular-nums text-green-900 leading-none">
                      {autoSqft.toLocaleString()}
                      <span className="text-sm font-normal text-green-700 ml-1">sq ft</span>
                    </p>
                  </div>
                  <div className="h-9 w-9 rounded-full bg-green-700/10 flex items-center justify-center">
                    <Leaf className="h-4 w-4 text-green-700" />
                  </div>
                </div>
                <Button
                  className="w-full bg-green-700 hover:bg-green-800 text-white"
                  onClick={() => {
                    setSqft(autoSqft)
                    setLiveSqft(autoSqft)
                    setStep('quote')
                  }}
                >
                  Use This Area
                </Button>
                <button
                  className="w-full text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                  onClick={() => {
                    setBoundaryState('none')
                    setStep('draw')
                    startDrawing()
                  }}
                >
                  Draw manually instead
                </button>
              </>
            )}

            {/* ── State 6: no footprint found (or idle fallback) ── */}
            {mapReady && (boundaryState === 'none' || boundaryState === 'idle') && (
              <>
                <div className="flex items-start gap-2">
                  <MapPin className="h-4 w-4 text-green-700 mt-0.5 shrink-0" />
                  <p className="text-sm font-medium leading-snug">{address}</p>
                </div>
                <p className="text-sm text-muted-foreground">
                  Tap <strong>Start Drawing</strong> then click around your lawn boundary.
                  Click the first point again to close the shape.
                </p>
                <Button
                  className="w-full bg-green-700 hover:bg-green-800 text-white"
                  onClick={() => {
                    setStep('draw')
                    startDrawing()
                  }}
                >
                  Start Drawing
                </Button>
              </>
            )}

          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════
          STEP 3 — Draw mode (polygon + live counter)
      ════════════════════════════════════════════ */}
      {step === 'draw' && (
        <>
          {/* ── Drawing controls — visible while the user is still placing points ── */}
          {boundaryState !== 'analyzing' && boundaryState !== 'analyzed' && boundaryState !== 'found' && (
            <>
              {/* Live sqft pill — top centre */}
              <div className="absolute top-5 left-1/2 -translate-x-1/2 z-10">
                <div className="bg-white/95 backdrop-blur-sm rounded-full shadow-lg px-5 py-2.5 flex items-center gap-2">
                  {liveSqft > 0 ? (
                    <>
                      <span className="text-lg font-bold tabular-nums">
                        {liveSqft.toLocaleString()}
                      </span>
                      <span className="text-sm text-muted-foreground">sq ft</span>
                    </>
                  ) : (
                    <span className="text-sm text-muted-foreground animate-pulse">
                      Tap to place boundary points…
                    </span>
                  )}
                </div>
              </div>

              {/* Contextual hint pill */}
              <div className="absolute top-20 left-1/2 -translate-x-1/2 z-10 pointer-events-none">
                <span
                  className={cn(
                    'text-xs px-3 py-1.5 rounded-full whitespace-nowrap transition-colors duration-300',
                    snapReady
                      ? 'bg-green-700/80 text-white'
                      : 'bg-black/50 text-white',
                  )}
                >
                  {snapReady
                    ? 'Tap the ⬤ start point to close — or tap Done'
                    : 'Tap points around your lawn boundary'}
                </span>
              </div>

              {/* Bottom controls */}
              <div className="absolute bottom-8 left-1/2 -translate-x-1/2 z-10 flex items-center gap-3">
                <Button
                  variant="outline"
                  className="bg-white/90 backdrop-blur-sm shadow-lg border-gray-200"
                  onClick={() => {
                    clearDrawing()
                    startDrawing()
                  }}
                >
                  <RotateCcw className="h-4 w-4 mr-2" />
                  Clear &amp; Redraw
                </Button>

                {liveSqft > 0 && (
                  <Button
                    className="bg-green-700 hover:bg-green-800 text-white shadow-lg"
                    onClick={finishDrawing}
                  >
                    Done
                  </Button>
                )}
              </div>
            </>
          )}

          {/* ── Post-draw result card — replaces controls once polygon is submitted ── */}
          {(boundaryState === 'analyzing' || boundaryState === 'analyzed' || boundaryState === 'found') && (
            <div className="absolute top-5 left-1/2 -translate-x-1/2 z-10 w-[90vw] max-w-sm">
              <div className="bg-white/95 backdrop-blur-sm rounded-2xl shadow-xl px-5 py-5 space-y-3">

                {/* Spinner while Gemini is working */}
                {boundaryState === 'analyzing' && (
                  <>
                    <div className="flex items-start gap-2">
                      <MapPin className="h-4 w-4 text-green-700 mt-0.5 shrink-0" />
                      <p className="text-sm font-medium leading-snug">{address}</p>
                    </div>
                    <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
                      <span className="h-4 w-4 border-2 border-green-700 border-t-transparent rounded-full animate-spin inline-block shrink-0" />
                      Analyzing lawn area…
                    </div>
                  </>
                )}

                {/* AI result */}
                {boundaryState === 'analyzed' && aiResult !== null && (
                  <>
                    <div className="flex items-start gap-2">
                      <MapPin className="h-4 w-4 text-green-700 mt-0.5 shrink-0" />
                      <p className="text-sm font-medium leading-snug">{address}</p>
                    </div>
                    <div className="bg-green-50 rounded-xl px-3 py-2.5 space-y-1">
                      <p className="text-xs text-green-800 font-medium">AI adjusted lawn area</p>
                      <p className="text-2xl font-bold tabular-nums text-green-900 leading-none">
                        {aiResult.lawnSqft.toLocaleString()}
                        <span className="text-sm font-normal text-green-700 ml-1">sq ft</span>
                      </p>
                      <p className="text-xs text-green-700">
                        {aiResult.lawnPct}% lawn · {aiResult.hardscapePct}% hardscape
                        <span className="text-green-600"> · {autoSqft.toLocaleString()} sq ft drawn</span>
                      </p>
                    </div>
                    <Button
                      className="w-full bg-green-700 hover:bg-green-800 text-white"
                      onClick={() => {
                        setSqft(aiResult.lawnSqft)
                        setLiveSqft(aiResult.lawnSqft)
                        setStep('quote')
                      }}
                    >
                      Use This Area
                    </Button>
                    <button
                      className="w-full text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                      onClick={() => {
                        setBoundaryState('none')
                        clearDrawing()
                        startDrawing()
                      }}
                    >
                      Draw again
                    </button>
                  </>
                )}

                {/* AI failed — show raw drawn area */}
                {boundaryState === 'found' && (
                  <>
                    <div className="flex items-start gap-2">
                      <MapPin className="h-4 w-4 text-green-700 mt-0.5 shrink-0" />
                      <p className="text-sm font-medium leading-snug">{address}</p>
                    </div>
                    <div className="flex items-center justify-between bg-green-50 rounded-xl px-3 py-2.5">
                      <div>
                        <p className="text-xs text-green-800 font-medium mb-0.5">Area drawn</p>
                        <p className="text-2xl font-bold tabular-nums text-green-900 leading-none">
                          {autoSqft.toLocaleString()}
                          <span className="text-sm font-normal text-green-700 ml-1">sq ft</span>
                        </p>
                      </div>
                      <div className="h-9 w-9 rounded-full bg-green-700/10 flex items-center justify-center">
                        <Leaf className="h-4 w-4 text-green-700" />
                      </div>
                    </div>
                    <Button
                      className="w-full bg-green-700 hover:bg-green-800 text-white"
                      onClick={() => {
                        setSqft(autoSqft)
                        setLiveSqft(autoSqft)
                        setStep('quote')
                      }}
                    >
                      Use This Area
                    </Button>
                    <button
                      className="w-full text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                      onClick={() => {
                        setBoundaryState('none')
                        clearDrawing()
                        startDrawing()
                      }}
                    >
                      Draw again
                    </button>
                  </>
                )}

              </div>
            </div>
          )}
        </>
      )}

      {/* ════════════════════════════════════════════
          STEPS 4 & 5 — Quote card slides up over map
      ════════════════════════════════════════════ */}
      {(step === 'quote' || step === 'form') && (
        <div className={cn(
          'absolute z-20 bg-white overflow-y-auto',
          mapReady
            ? 'bottom-0 left-0 right-0 rounded-t-3xl shadow-2xl animate-slide-up max-h-[85vh]'
            : 'inset-0',
        )}>
          {step === 'quote' && (
            <QuoteCard
              sqft={sqft}
              pricing={pricing}
              addOns={addOns}
              setAddOns={setAddOns}
              quote={quote}
              onClaim={() => setStep('form')}
              onRedraw={
                MAPS_KEY && mapReady
                  ? () => {
                      setStep('draw')
                      startDrawing()
                    }
                  : undefined
              }
            />
          )}

          {step === 'form' && (
            <LeadForm
              formData={formData}
              setFormData={setFormData}
              submitting={submitting}
              onSubmit={handleLeadSubmit}
              onBack={() => setStep('quote')}
            />
          )}
        </div>
      )}

      {/* ════════════════════════════════════════════
          STEP 6 — Confirmation screen
      ════════════════════════════════════════════ */}
      {step === 'confirmed' && <ConfirmedScreen name={confirmedName} />}
    </div>
  )
}

// ── Sub-components ─────────────────────────────────────────────────────────────

interface QuoteCardProps {
  sqft: number
  pricing: PricingConfig
  addOns: AddOns
  setAddOns: (a: AddOns) => void
  quote: { base: number; addOnsTotal: number; total: number; monthly: number }
  onClaim: () => void
  onRedraw?: () => void
}

function QuoteCard({ sqft, pricing, addOns, setAddOns, quote, onClaim, onRedraw }: QuoteCardProps) {
  const toggle = (key: keyof AddOns) => setAddOns({ ...addOns, [key]: !addOns[key] })

  const ADDONS: { key: keyof AddOns; label: string; amount: number }[] = [
    { key: 'edging', label: 'Edging', amount: pricing.edging_addon },
    { key: 'blowing', label: 'Cleanup / Blowing', amount: pricing.blowing_addon },
    { key: 'weedEating', label: 'Weed Eating', amount: pricing.weed_eating_addon },
  ]

  return (
    <div className="px-6 pt-4 pb-8 space-y-4">
      {/* Drag handle */}
      <div className="mx-auto w-10 h-1 bg-gray-200 rounded-full mb-2" />

      {/* Measured area */}
      <div className="flex items-start justify-between">
        <div>
          <p className="text-5xl font-bold tabular-nums leading-none">
            {sqft.toLocaleString()}
          </p>
          <p className="text-sm text-muted-foreground mt-1">square feet measured</p>
        </div>
        {onRedraw && (
          <button
            onClick={onRedraw}
            className="text-xs text-muted-foreground underline underline-offset-2 mt-1 hover:text-foreground transition-colors"
          >
            Redraw
          </button>
        )}
      </div>

      {/* Base price */}
      <div className="flex items-center justify-between border-t pt-4">
        <span className="text-sm font-medium">Base mowing</span>
        <span className="font-semibold tabular-nums">${quote.base.toFixed(2)}</span>
      </div>

      {/* Add-ons */}
      <div className="space-y-3">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Optional add-ons
        </p>
        {ADDONS.map(({ key, label, amount }) => (
          <div key={key} className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Checkbox
                id={`addon-${key}`}
                checked={addOns[key]}
                onCheckedChange={() => toggle(key)}
                className="border-green-700 data-[state=checked]:bg-green-700 data-[state=checked]:border-green-700"
              />
              <Label htmlFor={`addon-${key}`} className="text-sm cursor-pointer select-none">
                {label}
              </Label>
            </div>
            <span className="text-sm text-muted-foreground tabular-nums">+${amount}</span>
          </div>
        ))}
      </div>

      {/* Totals */}
      <div className="border-t pt-4 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium">Per visit</span>
          <span className="text-2xl font-bold tabular-nums">${quote.total.toFixed(2)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">Estimated monthly (×4 visits)</span>
          <span className="text-sm font-semibold text-green-700 tabular-nums">
            ${quote.monthly.toFixed(2)}/mo
          </span>
        </div>
      </div>

      <Button
        className="w-full h-12 bg-green-700 hover:bg-green-800 text-white text-base font-medium"
        onClick={onClaim}
      >
        Claim This Quote →
      </Button>
    </div>
  )
}

function LeadForm({
  formData,
  setFormData,
  submitting,
  onSubmit,
  onBack,
}: {
  formData: { name: string; phone: string; email: string }
  setFormData: (d: { name: string; phone: string; email: string }) => void
  submitting: boolean
  onSubmit: (e: React.FormEvent) => void
  onBack: () => void
}) {
  const update = (key: keyof typeof formData, val: string) =>
    setFormData({ ...formData, [key]: val })

  return (
    <form onSubmit={onSubmit} className="px-6 pt-4 pb-8 space-y-4">
      <div className="mx-auto w-10 h-1 bg-gray-200 rounded-full mb-2" />

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          className="text-muted-foreground hover:text-foreground transition-colors"
        >
          <ChevronLeft className="h-5 w-5" />
        </button>
        <h2 className="text-lg font-semibold">Claim your quote</h2>
      </div>

      <p className="text-sm text-muted-foreground">
        We&apos;ll reach out within 24 hours to confirm your appointment.
      </p>

      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="lead-name">Full name</Label>
          <Input
            id="lead-name"
            required
            value={formData.name}
            onChange={(e) => update('name', e.target.value)}
            placeholder="Jane Smith"
            autoFocus
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="lead-phone">Phone</Label>
          <Input
            id="lead-phone"
            type="tel"
            required
            value={formData.phone}
            onChange={(e) => update('phone', e.target.value)}
            placeholder="(555) 000-0000"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="lead-email">Email</Label>
          <Input
            id="lead-email"
            type="email"
            required
            value={formData.email}
            onChange={(e) => update('email', e.target.value)}
            placeholder="jane@example.com"
          />
        </div>
      </div>

      <Button
        type="submit"
        disabled={submitting}
        className="w-full h-12 bg-green-700 hover:bg-green-800 text-white text-base font-medium disabled:opacity-60"
      >
        {submitting ? 'Submitting…' : 'Get My Quote'}
      </Button>
    </form>
  )
}

function ConfirmedScreen({ name }: { name: string }) {
  return (
    <div className="absolute inset-0 z-30 bg-white flex flex-col items-center justify-center px-6 text-center">
      <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mb-6">
        <CheckCircle2 className="h-8 w-8 text-green-700" />
      </div>
      <h2 className="text-2xl font-bold mb-2">
        You&apos;re all set{name ? `, ${name}` : ''}!
      </h2>
      <p className="text-muted-foreground max-w-xs leading-relaxed">
        Justin&apos;s team will reach out within 24 hours to confirm your quote and schedule your
        first visit.
      </p>
      <div className="flex items-center gap-2 mt-10">
        <Leaf className="h-5 w-5 text-green-700" />
        <span className="text-lg font-bold">Sett.</span>
      </div>
    </div>
  )
}
