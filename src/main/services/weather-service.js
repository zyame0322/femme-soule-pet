/**
 * Zero-API-key real-time weather service powered by Open-Meteo.
 * Always reports updatedAt & stale status so UI never mistakes cached data for live data.
 */
'use strict';

const WMO_LABELS = {
  0: '晴朗', 1: '大部晴朗', 2: '多云', 3: '阴天',
  45: '有雾', 48: '冻雾', 51: '小毛毛雨', 53: '毛毛雨', 55: '浓毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨', 71: '小雪', 73: '中雪', 75: '大雪',
  80: '阵雨', 81: '强阵雨', 95: '雷暴',
};

function createWeatherService(config) {
  let timer = null;
  let lastSnapshot = null;
  let requestSeq = 0;
  let active = null;

  async function fetchNow() {
    const seq = ++requestSeq;
    active?.abort();
    const controller = new AbortController();
    active = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    const { latitude, longitude, cityName } = config.weather;
    const city = typeof cityName === 'string' ? cityName : '';
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(latitude)}` +
      `&longitude=${encodeURIComponent(longitude)}` +
      `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m` +
      `&timezone=auto`;
    try {
      const res = await fetch(url, { signal });
      signal.throwIfAborted();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      signal.throwIfAborted();
      const cur = json?.current;
      if (!Number.isFinite(cur?.temperature_2m) || !Number.isFinite(cur?.apparent_temperature)
          || !Number.isInteger(cur?.weather_code)) throw new Error('invalid_weather_response');
      lastSnapshot = {
        ok: true,
        stale: false,
        city,
        tempC: cur.temperature_2m,
        feelsLikeC: cur.apparent_temperature,
        humidity: Number.isFinite(cur.relative_humidity_2m) ? cur.relative_humidity_2m : null,
        windKmh: Number.isFinite(cur.wind_speed_10m) ? cur.wind_speed_10m : null,
        code: cur.weather_code,
        label: WMO_LABELS[cur.weather_code] || '未知天气',
        updatedAt: Date.now(),
      };
      return lastSnapshot;
    } catch {
      // A superseded request must not even mark a newer result stale.
      if (seq !== requestSeq) {
        return lastSnapshot ?? { ok: false, stale: true, city, error: 'cancelled', updatedAt: null };
      }
      if (lastSnapshot) {
        lastSnapshot = { ...lastSnapshot, stale: true, error: 'weather_unavailable' };
        return lastSnapshot;
      }
      return { ok: false, stale: true, city, error: 'weather_unavailable', updatedAt: null };
    } finally {
      if (active === controller) active = null;
    }
  }

  function start(onUpdate) {
    stop();
    const refreshMs = Math.max(5, config.weather.refreshMinutes || 30) * 60_000;
    const tick = async () => {
      if (timer !== poller) return;
      const pending = fetchNow();
      const seq = requestSeq;
      const snapshot = await pending;
      if (seq === requestSeq) onUpdate(snapshot);
    };
    const poller = setInterval(tick, refreshMs);
    timer = poller;
    tick();
  }

  function stop() {
    requestSeq++;
    active?.abort();
    active = null;
    if (timer !== null) clearInterval(timer);
    timer = null;
  }

  return { fetchNow, start, stop, getSnapshot: () => lastSnapshot };
}

module.exports = { createWeatherService };
