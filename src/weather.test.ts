import { describe, expect, test } from "bun:test";
import { WEATHER_LOCATION, formatWeather, localDateTime, weatherLabel } from "./weather";

describe("weather widget formatting", () => {
  test("maps WMO codes to short labels", () => {
    expect(weatherLabel(0)).toBe("clear");
    expect(weatherLabel(2)).toBe("partly cloudy");
    expect(weatherLabel(3)).toBe("overcast");
    expect(weatherLabel(53)).toBe("drizzle");
    expect(weatherLabel(63)).toBe("rain");
    expect(weatherLabel(95)).toBe("thunderstorm");
    expect(weatherLabel(1234)).toBe("");
  });

  test("formats temperature with and without a label", () => {
    expect(formatWeather({ city: "Pune", tempC: 29, code: 3, label: "overcast" })).toBe("29°C overcast");
    expect(formatWeather({ city: "", tempC: 0, code: 999, label: "" })).toBe("0°C");
  });

  test("defaults to Jalna and formats local date-time", () => {
    expect(WEATHER_LOCATION.city).toBe("Jalna");
    expect(WEATHER_LOCATION.latitude).toBeGreaterThan(19);
    expect(WEATHER_LOCATION.latitude).toBeLessThan(20);
    expect(localDateTime(new Date(2026, 11, 22, 9, 5))).toBe("2026-12-22 09:05");
  });
});
