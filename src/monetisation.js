// Client side of monetisation: qualified listen tracking and ad serving.
// Every count is re-checked by the server; the client only reports.

const DEFAULT_CONFIG = { listensEnabled: false, adsEnabled: false, bannersEnabled: false, adEveryTracks: 4, listenMinSeconds: 30 };
const TRACKS_SINCE_AD_KEY = "mm_tracks_since_ad";

let config = DEFAULT_CONFIG;
let configPromise = null;

export function loadMonetisationConfig() {
  configPromise ||= fetch("/api/monetisation/config")
    .then(response => (response.ok ? response.json() : DEFAULT_CONFIG))
    .catch(() => DEFAULT_CONFIG)
    .then(value => { config = { ...DEFAULT_CONFIG, ...value }; return config; });
  return configPromise;
}

function postJson(path, body) {
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true })
    .then(response => response.json().catch(() => ({})))
    .catch(() => ({}));
}

/**
 * Follows the real playback time of the current track (seeking forward does
 * not count) and reports a listen once enough seconds were actually heard.
 */
export function createListenTracker(audio, { isPaused = () => false } = {}) {
  let current = null;

  function reset(key) {
    current = key ? { key, ticket: null, starting: false, played: 0, last: null, done: false } : null;
  }

  audio.addEventListener("timeupdate", () => {
    if (!current || isPaused() || !config.listensEnabled) return;
    const time = audio.currentTime;
    if (current.last !== null) {
      const delta = time - current.last;
      if (delta > 0 && delta < 2) current.played += delta;
    }
    current.last = time;
    if (!current.ticket && !current.starting && current.played > 0) {
      const tracked = current;
      tracked.starting = true;
      postJson("/api/listens/start", { key: tracked.key }).then(data => { tracked.ticket = data.ticket || null; });
    }
    // A small margin keeps the client behind the server's own clock check.
    if (current.ticket && !current.done && current.played >= config.listenMinSeconds + 2) {
      current.done = true;
      postJson("/api/listens/complete", { ticket: current.ticket });
    }
  });
  audio.addEventListener("seeking", () => { if (current) current.last = null; });

  return {
    /** Call whenever a catalogue track is loaded (or restarted by "repeat"). */
    trackStarted(key) { reset(key); },
    stop() { reset(null); }
  };
}

/** Returns an audio ad to play before `nextTrackKey`, or null when none is due. */
export async function nextAudioAd(nextTrackKey) {
  await loadMonetisationConfig();
  if (!config.adsEnabled) return null;
  const count = Number(sessionStorage.getItem(TRACKS_SINCE_AD_KEY) || 0) + 1;
  if (count < config.adEveryTracks) {
    sessionStorage.setItem(TRACKS_SINCE_AD_KEY, String(count));
    return null;
  }
  try {
    const response = await fetch(`/api/ads/next?kind=audio&context=${encodeURIComponent(nextTrackKey || "")}`);
    if (response.status !== 200) return null;
    sessionStorage.setItem(TRACKS_SINCE_AD_KEY, "0");
    return await response.json();
  } catch {
    return null;
  }
}

/** Fetches a banner and reports its impression right away (it is shown immediately). */
export async function fetchBanner(contextKey) {
  await loadMonetisationConfig();
  if (!config.adsEnabled || !config.bannersEnabled) return null;
  try {
    const response = await fetch(`/api/ads/next?kind=banner&context=${encodeURIComponent(contextKey || "")}`);
    if (response.status !== 200) return null;
    const ad = await response.json();
    postJson("/api/ads/impression", { ticket: ad.ticket });
    return ad;
  } catch {
    return null;
  }
}

export function reportAdImpression(ad) {
  if (ad?.ticket) postJson("/api/ads/impression", { ticket: ad.ticket });
}

export function reportAdClick(ad) {
  if (ad?.ticket) postJson("/api/ads/click", { ticket: ad.ticket });
}
