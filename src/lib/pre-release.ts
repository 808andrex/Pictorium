import type { TMDBReleaseDatesResponse } from "./tmdb"

/**
 * Stato "pre-digitale" di un film: uscito al cinema (o in arrivo) ma non
 * ancora disponibile in digitale/streaming. Quando attivo e il flag `pre`
 * è abilitato, il poster viene scurito e mostra il badge "Coming Soon".
 *
 * Solo film: per le serie la first_air_date coincide con la disponibilità,
 * quindi la route considera "in arrivo" quelle con data futura.
 */

// TMDB release type 4 = Digital (3 = Theatrical, 5 = Physical, 6 = TV).
const DIGITAL_RELEASE_TYPE = 4
const THEATRICAL_RELEASE_TYPES: readonly number[] = [2, 3]

// Finestra "ancora al cinema": senza data digitale nota, un film uscito da
// poco senza offerte streaming è quasi sempre in finestra theatrical.
const THEATRICAL_WINDOW_MS = 120 * 24 * 60 * 60 * 1000

// Oltre questa età della data teatrale il rilevamento non può più dare un
// esito (finestra 120gg; margine ampio per uscite digitali molto ritardate):
// si salta ogni chiamata upstream e il poster resta normale.
const DETECTION_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000

/**
 * True se vale la pena interrogare TMDB/JustWatch: data teatrale ignota
 * (fail-open) o futura/recente. Film vecchi → false, zero rete.
 */
export function isWithinDetectionWindow(
  theatricalDate: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!theatricalDate) return true
  const t = Date.parse(theatricalDate)
  if (!Number.isFinite(t)) return true
  return now - t < DETECTION_MAX_AGE_MS
}

/**
 * True se una sonda di disponibilità (JustWatch) può ancora cambiare il verdetto
 * di `resolveTheatricalPhase`: con data digitale passata o data teatrale ignota/
 * oltre la finestra il verdetto è già null qualunque sia la risposta, quindi la
 * chiamata si risparmia (JW è la fonte instabile e rate-limitata).
 */
export function availabilityProbeCanMatter(
  theatricalDate: string | null | undefined,
  digitalDate: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (digitalDate) {
    const d = Date.parse(`${digitalDate}T00:00:00Z`)
    return Number.isFinite(d) && d > now
  }
  if (!theatricalDate) return false
  const t = Date.parse(theatricalDate)
  if (!Number.isFinite(t)) return false
  return t > now || now - t < THEATRICAL_WINDOW_MS
}

// Opacità del velo nero sul poster pre-release (0-1).
export const PRE_RELEASE_DIM_ALPHA = 0.45

// Sfocatura lieve sul poster di sfondo pre-release (raggio/sigma Sharp).
// Ammorbidisce il poster sotto al velo senza renderlo irriconoscibile.
export const PRE_RELEASE_BLUR_SIGMA = 4

/**
 * Prima data `YYYY-MM-DD` tra i tipi richiesti per la regione, o null. Match
 * esatto sulla regione, nessun fallback: la data di un altro paese non dice
 * nulla sulla disponibilità locale.
 */
function earliestReleaseDate(
  resp: TMDBReleaseDatesResponse | null | undefined,
  regionCode: string,
  types: readonly number[],
): string | null {
  const results = resp?.results
  if (!Array.isArray(results) || results.length === 0) return null
  const entry = results.find(
    (r) => r.iso_3166_1?.toUpperCase() === regionCode.toUpperCase(),
  )
  const list = entry?.release_dates
  if (!Array.isArray(list) || list.length === 0) return null
  const dates = list
    .filter((d) => types.includes(d.type) && typeof d.release_date === "string")
    .map((d) => d.release_date.slice(0, 10))
    .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s))
    .sort()
  return dates[0] ?? null
}

/** Prima data di uscita digitale (type 4) per la regione. */
export function extractDigitalReleaseDate(
  resp: TMDBReleaseDatesResponse | null | undefined,
  regionCode: string,
): string | null {
  return earliestReleaseDate(resp, regionCode, [DIGITAL_RELEASE_TYPE])
}

/**
 * Prima data al cinema (type 2 limitata, 3 sala; la premiere type 1 è esclusa)
 * per la regione. Stessa regola di `theatricalDate` in pictorium-theatrical-database.
 */
export function extractTheatricalReleaseDate(
  resp: TMDBReleaseDatesResponse | null | undefined,
  regionCode: string,
): string | null {
  return earliestReleaseDate(resp, regionCode, THEATRICAL_RELEASE_TYPES)
}

export interface WatchProvidersLike {
  id?: number
  results?: Record<string, Record<string, unknown> | undefined> | null
}

/**
 * Disponibilità digitale da TMDB `/watch/providers` (chiave tmdbId, quindi
 * immune ai miss della ricerca JustWatch per titolo). True se la regione ha
 * almeno un provider flatrate/rent/buy/ads/free; altrimenti null: l'assenza
 * NON prova l'indisponibilità (dato ignoto, mai false).
 */
export function extractProviderAvailability(
  resp: WatchProvidersLike | null | undefined,
  regionCode: string,
): boolean | null {
  const entry = resp?.results?.[regionCode.toUpperCase()]
  if (!entry) return null
  const has = ["flatrate", "rent", "buy", "ads", "free"].some((k) => {
    const v = entry[k]
    return Array.isArray(v) && v.length > 0
  })
  return has ? true : null
}

export interface JWOfferLike {
  monetizationType?: string | null
  presentationType?: string | null
}

/**
 * True se almeno un'offerta è digitale (streaming/noleggio/acquisto).
 * Le offerte CINEMA (biglietti al cinema) NON contano: un film ancora in
 * sala è esattamente il caso pre-digitale. Campo `monetizationType`
 * assente → contato (compatibilità con shape inattese, mai nascondere per
 * metadati incompleti).
 */
export function hasDigitalOffer(offers: JWOfferLike[] | null | undefined): boolean {
  if (!Array.isArray(offers) || offers.length === 0) return false
  return offers.some((o) => (o.monetizationType || "").toUpperCase() !== "CINEMA")
}

export interface PreReleaseInput {
  mediaType: "movie" | "tv"
  /** Data teatrale TMDB (`release_date`), `YYYY-MM-DD` o null. */
  theatricalDate?: string | null
  /** Data digitale TMDB (type 4) per la regione, `YYYY-MM-DD` o null. */
  digitalDate?: string | null
  /**
   * Disponibilità streaming/digitale da JustWatch (precedenza su TMDB):
   * true = ha offerte → disponibile; false = nessuna offerta → non disponibile;
   * null = dato ignoto (errore fetch) → non disqualifica: si usa la sola
   * finestra theatrical, mai un flip del poster a ogni errore JW.
   */
  jwAvailable?: boolean | null
  now?: number
}

/**
 * Fase teatrale di un film in stato pre-digitale:
 * - `upcoming`: non ancora uscito (data teatrale futura, o digitale futuro
 *   senza data teatrale passata) → badge "Prossimamente".
 * - `inTheaters`: già uscito in sala (data teatrale passata, dentro la
 *   finestra) e non ancora digitale → badge "Al cinema".
 */
export type TheatricalPhase = "upcoming" | "inTheaters"

/**
 * Fase teatrale del film, con la stessa precedenza di `isDigitalPreRelease`
 * (JustWatch vince su TMDB; senza data digitale conta la finestra theatrical).
 * Fail-open: a dati ignoti ritorna null e il poster resta normale (mai
 * scurire per un buco nei metadati).
 *
 * La distinzione è SOLO la data teatrale: una data digitale futura resta
 * "upcoming" anche con un'uscita in sala recente — sappiamo che il film ha
 * una release digitale programmata, quindi non affermiamo che sia in sala.
 */
export function resolveTheatricalPhase(input: PreReleaseInput): TheatricalPhase | null {
  if (input.mediaType !== "movie") return null
  // JustWatch ha la precedenza: offerte presenti = disponibile, punto.
  if (input.jwAvailable === true) return null
  const now = input.now ?? Date.now()
  const theatricalTime = input.theatricalDate ? Date.parse(input.theatricalDate) : NaN
  const inPastTheatricalWindow =
    Number.isFinite(theatricalTime) &&
    theatricalTime <= now &&
    now - theatricalTime < THEATRICAL_WINDOW_MS

  if (input.digitalDate) {
    const t = Date.parse(`${input.digitalDate}T00:00:00Z`)
    if (!Number.isFinite(t)) return null
    if (t <= now) return null
    // Future digital date + already released in theaters -> currently in theaters
    return inPastTheatricalWindow ? "inTheaters" : "upcoming"
  }

  // Senza data digitale:
  // - data teatrale futura (non ancora uscito) e nessuna offerta streaming → "upcoming"
  // - dentro la finestra teatrale passata → "inTheaters" se JW conferma assenza (false)
  //   oppure entro i primi 60 giorni se JW non ha risposto (null).
  if (Number.isFinite(theatricalTime)) {
    if (theatricalTime > now) return "upcoming"
    if (inPastTheatricalWindow) {
      if (input.jwAvailable === false) return "inTheaters"
      const RECENT_IN_THEATERS_MS = 90 * 24 * 60 * 60 * 1000
      if (input.jwAvailable == null && now - theatricalTime < RECENT_IN_THEATERS_MS) {
        return "inTheaters"
      }
    }
  }
  return null
}

/**
 * True se il film è in stato pre-digitale (una qualsiasi delle due fasi).
 * Fail-open: a dati ignoti il poster resta normale.
 */
export function isDigitalPreRelease(input: PreReleaseInput): boolean {
  return resolveTheatricalPhase(input) !== null
}

/** Max days ahead (approx. 3 calendar months) to show the concrete arrival date. */
export const UPCOMING_DATE_WINDOW_DAYS = 92

const MONTHS_ES_SHORT = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"] as const
const MONTHS_EN_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const

function parseUtcDate(dateStr: string | null | undefined): { y: number; m: number; d: number; utc: number } | null {
  if (!dateStr) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim())
  if (!match) return null
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  if (!Number.isFinite(y) || m < 1 || m > 12 || d < 1 || d > 31) return null
  return { y, m, d, utc: Date.UTC(y, m - 1, d) }
}

function todayUtcMs(nowMs: number): number {
  const d = new Date(nowMs)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

/**
 * Picks the earliest strictly-future YYYY-MM-DD date from the candidates.
 */
export function selectNearestFutureDate(
  dates: ReadonlyArray<string | null | undefined>,
  nowMs: number = Date.now(),
): string | null {
  const today = todayUtcMs(nowMs)
  let best: { raw: string; utc: number } | null = null
  for (const raw of dates) {
    const parsed = parseUtcDate(raw)
    if (!parsed || parsed.utc <= today) continue
    if (!best || parsed.utc < best.utc) {
      best = { raw: raw!.trim().slice(0, 10), utc: parsed.utc }
    }
  }
  return best?.raw ?? null
}

/**
 * Formats an upcoming release date when it falls within the 3-month window
 * (`1..92` days ahead). Returns e.g. `"Llega 1 Ene"` / `"Llega 31 Dic"` in
 * Spanish, or `null` when outside the window or invalid (caller falls back to
 * `PRÓXIMAMENTE`).
 */
export function formatUpcomingDateLabel(
  dateStr: string | null | undefined,
  locale: string = "es",
  nowMs: number = Date.now(),
): string | null {
  const parsed = parseUtcDate(dateStr)
  if (!parsed) return null
  const diffDays = Math.round((parsed.utc - todayUtcMs(nowMs)) / 86_400_000)
  if (diffDays <= 0 || diffDays > UPCOMING_DATE_WINDOW_DAYS) return null
  if (locale.toLowerCase().startsWith("en")) {
    return `Arrives ${MONTHS_EN_SHORT[parsed.m - 1]} ${parsed.d}`
  }
  return `Llega ${parsed.d} ${MONTHS_ES_SHORT[parsed.m - 1]}`
}

export type RecentReleaseTier = "estreno" | "nuevo"

/**
 * Classifies a past release/launch date into the 30-day recency window:
 * - `0..7` days ago -> `"estreno"` (`ESTRENO`)
 * - `8..30` days ago -> `"nuevo"` (`NUEVO`)
 * - future or `> 30` days ago -> `null`
 */
export function resolveRecentReleaseTier(
  dates: ReadonlyArray<string | null | undefined>,
  nowMs: number = Date.now(),
): RecentReleaseTier | null {
  const today = todayUtcMs(nowMs)
  let bestDiff: number | null = null
  for (const raw of dates) {
    const parsed = parseUtcDate(raw)
    if (!parsed) continue
    const diffDays = Math.floor((today - parsed.utc) / 86_400_000)
    if (diffDays < 0 || diffDays > 30) continue
    if (bestDiff === null || diffDays < bestDiff) {
      bestDiff = diffDays
    }
  }
  if (bestDiff === null) return null
  return bestDiff <= 7 ? "estreno" : "nuevo"
}
