// Live clock + weather for the TUI header and the agent's environment prompt.
// Location is fixed to Jalna, Maharashtra: IP geolocation put this connection
// in Pune, a different city on the same ISP block. Data from Open-Meteo
// (keyless, no API key needed).

export const WEATHER_LOCATION = { city: "Jalna", latitude: 19.841, longitude: 75.8814 } as const;

export interface WeatherSnapshot {
  city: string;
  tempC: number;
  code: number;
  label: string;
}

/** WMO weather code (Open-Meteo `weather_code`) → short human label. */
export function weatherLabel(code: number): string {
  if (code === 0) return "clear";
  if (code === 1) return "mostly clear";
  if (code === 2) return "partly cloudy";
  if (code === 3) return "overcast";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 57) return "drizzle";
  if (code === 61) return "light rain";
  if (code === 63) return "rain";
  if (code === 65) return "heavy rain";
  if (code === 66 || code === 67) return "freezing rain";
  if (code === 71) return "light snow";
  if (code === 73) return "snow";
  if (code === 75) return "heavy snow";
  if (code === 77) return "snow grains";
  if (code === 80) return "light showers";
  if (code === 81) return "showers";
  if (code === 82) return "heavy showers";
  if (code === 85 || code === 86) return "snow showers";
  if (code === 95) return "thunderstorm";
  if (code === 96 || code === 99) return "thunderstorm with hail";
  return "";
}

export function formatWeather(w: WeatherSnapshot): string {
  const temp = `${w.tempC}°C`;
  return w.label ? `${temp} ${w.label}` : temp;
}

/** Local date and time as YYYY-MM-DD HH:MM in the machine's timezone. */
export function localDateTime(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`;
}

/** IANA timezone name of the machine, or "" when the runtime cannot tell. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
}

/** Best-effort fetch; returns null on any failure so callers can omit weather. */
export async function fetchWeather(timeoutMs = 3500): Promise<WeatherSnapshot | null> {
  try {
    const { latitude, longitude, city } = WEATHER_LOCATION;
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${latitude}` +
      `&longitude=${longitude}&current=temperature_2m,weather_code&timezone=auto`;
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = (await res.json()) as { current?: { temperature_2m?: unknown; weather_code?: unknown } };
    const temp = data?.current?.temperature_2m;
    const code = data?.current?.weather_code;
    if (typeof temp !== "number" || typeof code !== "number") return null;
    return { city, tempC: Math.round(temp), code, label: weatherLabel(code) };
  } catch {
    return null;
  }
}
