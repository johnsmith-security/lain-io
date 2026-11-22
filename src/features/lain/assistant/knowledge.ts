// What Lain can look up (docs/PLAN-assistant.md, "what's left" step 4), from the phone, with no
// account, key or server of ours: the weather from Open-Meteo and facts from Wikipedia. Only the
// place or topic asked about leaves the phone. Pure fetch code: tested in Node.

/** Wikimedia asks clients to identify themselves; nothing personal goes in it. */
const USER_AGENT = 'LainIO/1.0 (on-device assistant)';

async function getJson(url: string, timeoutMs = 8000): Promise<any> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'Api-User-Agent': USER_AGENT, 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: abort.signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`the service answered ${res.status}`);
    return await res.json();
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('no answer from the internet; is the phone offline?');
    if (error instanceof TypeError) throw new Error('no internet connection');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- weather (Open-Meteo) ----------------

/** WMO weather codes, as words. */
const WMO: Record<number, string> = {
  0: 'clear sky', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'heavy freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'heavy freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers', 82: 'violent showers',
  85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail',
};
export const describeWeather = (code: number) => WMO[code] ?? 'unsettled weather';

export type Place = { name: string; lat: number; lon: number; timezone?: string };

/** "Tokyo" → the best-known place of that name. */
export async function geocode(place: string): Promise<Place | null> {
  const data = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(place)}&count=1&language=en&format=json`);
  const hit = data?.results?.[0];
  if (!hit) return null;
  const where = [hit.name, hit.admin1 && hit.admin1 !== hit.name ? hit.admin1 : null, hit.country].filter(Boolean).join(', ');
  return { name: where, lat: hit.latitude, lon: hit.longitude, timezone: hit.timezone };
}

export type Forecast = {
  now: string;
  today: string;
  tomorrow: string;
};

const day = (d: any, i: number) => {
  const rain = d.precipitation_probability_max?.[i];
  return `${describeWeather(d.weather_code[i])}, ${Math.round(d.temperature_2m_min[i])}° to ${Math.round(d.temperature_2m_max[i])}°${rain != null ? `, ${rain}% chance of rain` : ''}`;
};

/** Now, today and tomorrow at a place, in °C and km/h, in its own time zone. */
export async function forecast(lat: number, lon: number): Promise<Forecast> {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}`
    + '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m'
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=2&timezone=auto';
  const data = await getJson(url);
  if (!data?.current || !data?.daily) throw new Error('the weather service sent nothing');
  const c = data.current;
  return {
    now: `${Math.round(c.temperature_2m)}° (feels like ${Math.round(c.apparent_temperature)}°), ${describeWeather(c.weather_code)}, wind ${Math.round(c.wind_speed_10m)} km/h`,
    today: day(data.daily, 0),
    tomorrow: day(data.daily, 1),
  };
}

// ---------------- time zones and the sun ----------------

/** The local time in `timezone` (IANA), and how far it is from this phone's time. */
export function timeIn(timezone: string, now = new Date()): { time: string; day: string; difference: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23', weekday: 'long',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const there = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  const here = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes());
  const hours = Math.round(((there - here) / 3_600_000) * 4) / 4;
  const pad = (v: string) => v.padStart(2, '0');
  return {
    time: `${pad(parts.hour)}:${pad(parts.minute)}`,
    day: parts.weekday,
    difference: hours === 0 ? 'same time as here' : `${Math.abs(hours)} hour${Math.abs(hours) === 1 ? '' : 's'} ${hours > 0 ? 'ahead of' : 'behind'} here`,
  };
}

/** Sunrise and sunset at a place, today and tomorrow, in its own time ("07:12"). */
export async function sunTimes(lat: number, lon: number): Promise<{ today: { sunrise: string; sunset: string }; tomorrow: { sunrise: string; sunset: string } }> {
  const data = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&daily=sunrise,sunset&forecast_days=2&timezone=auto`);
  const d = data?.daily;
  if (!d?.sunrise?.length) throw new Error('the weather service sent nothing');
  const clock = (iso: string) => iso.slice(11, 16);
  return { today: { sunrise: clock(d.sunrise[0]), sunset: clock(d.sunset[0]) }, tomorrow: { sunrise: clock(d.sunrise[1]), sunset: clock(d.sunset[1]) } };
}

// ---------------- Wiktionary ----------------

const stripHtml = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

/** A word's meanings from Wiktionary (English entries): up to three, each with its part of speech. */
export async function define(word: string): Promise<{ word: string; meanings: string[] } | null> {
  const w = word.trim().toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/[?.!"“”]/g, '');
  if (!w) return null;
  const data = await getJson(`https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(w)}`);
  const entries: any[] = data?.en ?? [];
  const meanings: string[] = [];
  for (const e of entries) {
    for (const d of e.definitions ?? []) {
      const text = stripHtml(String(d.definition ?? ''));
      if (text && meanings.length < 3) meanings.push(`(${String(e.partOfSpeech ?? '').toLowerCase()}) ${text}`);
    }
  }
  return meanings.length ? { word: w, meanings } : null;
}

// ---------------- Wikipedia ----------------

export type Article = { title: string; summary: string; url: string };

/** The Wikipedia article that best matches `topic`, summarized (its first paragraph). */
export async function wikipedia(topic: string, lang = 'en'): Promise<Article | null> {
  const base = `https://${lang}.wikipedia.org`;
  const search = await getJson(`${base}/w/rest.php/v1/search/title?q=${encodeURIComponent(topic)}&limit=1`);
  const key = search?.pages?.[0]?.key;
  if (!key) return null;
  const page = await getJson(`${base}/api/rest_v1/page/summary/${encodeURIComponent(key)}`);
  if (!page?.extract) return null;
  const summary = String(page.extract).replace(/\s+/g, ' ').trim();
  return {
    title: page.title ?? key,
    // A few sentences are enough to answer from, and keep her reply short.
    summary: summary.length > 700 ? `${summary.slice(0, 700).replace(/\s+\S*$/, '')}…` : summary,
    url: page.content_urls?.desktop?.page ?? `${base}/wiki/${key}`,
  };
}
