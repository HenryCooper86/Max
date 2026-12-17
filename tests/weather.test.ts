import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assessWeatherRisk,
  buildWeatherSummary,
  describeWeatherCode,
  fetchRiderWeather,
  findPlace
} from "../server/weather";

describe("describeWeatherCode", () => {
  it("maps clear sky", () => {
    expect(describeWeatherCode(0)).toBe("晴");
  });

  it("maps moderate rain", () => {
    expect(describeWeatherCode(63)).toBe("中雨");
  });

  it("maps thunderstorms", () => {
    expect(describeWeatherCode(95)).toContain("雷");
  });

  it("falls back for unknown codes", () => {
    expect(describeWeatherCode(424242)).toBe("未知天气");
  });
});

describe("assessWeatherRisk", () => {
  it("marks calm clear weather as normal", () => {
    expect(assessWeatherRisk("晴", 8).riskLevel).toBe("normal");
  });

  it("marks rain or strong wind as caution", () => {
    expect(assessWeatherRisk("小雨", 10).riskLevel).toBe("caution");
    expect(assessWeatherRisk("晴", 28).riskLevel).toBe("caution");
  });

  it("marks severe weather as critical", () => {
    expect(assessWeatherRisk("雷阵雨", 12).riskLevel).toBe("critical");
    expect(assessWeatherRisk("晴", 48).riskLevel).toBe("critical");
  });
});

describe("buildWeatherSummary", () => {
  it("includes the description, temperature, and wind", () => {
    const summary = buildWeatherSummary("晴", 22, 10);
    expect(summary).toContain("晴");
    expect(summary).toContain("22");
    expect(summary).toContain("10");
  });

  it("warns about crosswind when wind is strong", () => {
    expect(buildWeatherSummary("多云", 18, 40)).toContain("横风");
  });

  it("stays quiet about wind when it is calm", () => {
    expect(buildWeatherSummary("晴", 20, 5)).not.toContain("横风");
  });
});

describe("findPlace", () => {
  const listing = (known: Record<string, object[]>) => {
    const asked: string[] = [];
    const request = (async (url: URL) => {
      const name = url.searchParams.get("name")!;
      asked.push(name);
      return new Response(JSON.stringify(known[name] ? { results: known[name] } : {}));
    }) as unknown as typeof fetch;
    return { asked, request };
  };
  const beijing = {
    name: "北京",
    admin1: "北京市",
    country: "中国",
    latitude: 39.9,
    longitude: 116.4,
    population: 18960744
  };
  const hamlet = { name: "北京市", admin1: "伊利诺伊州", country: "美国", latitude: 41, longitude: -88 };

  it("finds a place by the name it is listed under, however it was said", async () => {
    const { asked, request } = listing({ 北京: [hamlet, beijing], 北京市: [hamlet] });
    expect(await findPlace("北京市", "zh", request)).toEqual({ name: "北京, 北京市, 中国", lat: 39.9, lon: 116.4 });
    expect(asked).toEqual(["北京"]);
    expect(await findPlace("北京，中国", "zh", request)).toMatchObject({ lat: 39.9 });
  });

  it("takes a lone hamlet, but does not choose between several", async () => {
    expect(await findPlace("Tiny", "en", listing({ Tiny: [hamlet] }).request)).toMatchObject({ lat: 41 });
    expect(await findPlace("Tiny", "en", listing({ Tiny: [hamlet, hamlet] }).request)).toBeUndefined();
  });

  it("finds nothing rather than guessing, and reports a failed lookup", async () => {
    expect(await findPlace("Nowhereville", "en", listing({}).request)).toBeUndefined();
    expect(await findPlace(" ", "en", listing({}).request)).toBeUndefined();
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    await expect(findPlace("Paris", "en", down)).rejects.toThrow("503");
  });
});

describe("fetchRiderWeather", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubFetch = (json: unknown, ok = true) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => json }))
    );

  it("throws on a 200 response whose body lacks current conditions", async () => {
    // A malformed/partial 200 must NOT be coerced to a falsely reassuring
    // "clear / 0°C / calm / normal" reading; it must throw so callers fall back.
    stubFetch({});
    await expect(fetchRiderWeather(1, 2)).rejects.toThrow();
    stubFetch({ current: { temperature_2m: 21 } }); // missing weather_code / wind
    await expect(fetchRiderWeather(1, 2)).rejects.toThrow();
  });

  it("parses a well-formed response", async () => {
    stubFetch({ current: { temperature_2m: 21, weather_code: 0, wind_speed_10m: 5, is_day: 1 } });
    const weather = await fetchRiderWeather(1, 2);
    expect(weather.temperatureC).toBe(21);
    expect(weather.windSpeedKmh).toBe(5);
    expect(weather.description).toBe("晴");
    expect(weather.riskLevel).toBe("normal");
    expect(weather.isDay).toBe(true);
  });
});
