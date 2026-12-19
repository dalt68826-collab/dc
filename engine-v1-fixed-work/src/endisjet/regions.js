// Region presets, resolved from regions.json.
//
// Kept as JS as well as JSON so a browser can import it without a fetch and a
// bundler without a JSON plugin. regions.json stays the data file of record and
// tools/test-regions.js asserts the two agree.

export const REGIONS = Object.freeze({
  "us-east": {
    label: "US East",
    country: "US",
    timezone: "America/New_York",
    acceptLanguage: "en-US,en;q=0.9",
    lat: 40.7128,
    lon: -74.006,
    webrtc: "host",
  },
  "us-west": {
    label: "US West",
    country: "US",
    timezone: "America/Los_Angeles",
    acceptLanguage: "en-US,en;q=0.9",
    lat: 37.7749,
    lon: -122.4194,
    webrtc: "host",
  },
  uk: {
    label: "United Kingdom",
    country: "GB",
    timezone: "Europe/London",
    acceptLanguage: "en-GB,en;q=0.9",
    lat: 51.5072,
    lon: -0.1276,
    webrtc: "host",
  },
  de: {
    label: "Germany",
    country: "DE",
    timezone: "Europe/Berlin",
    acceptLanguage: "de-DE,de;q=0.9,en;q=0.7",
    lat: 52.52,
    lon: 13.405,
    webrtc: "host",
  },
  fr: {
    label: "France",
    country: "FR",
    timezone: "Europe/Paris",
    acceptLanguage: "fr-FR,fr;q=0.9,en;q=0.7",
    lat: 48.8566,
    lon: 2.3522,
    webrtc: "host",
  },
  nl: {
    label: "Netherlands",
    country: "NL",
    timezone: "Europe/Amsterdam",
    acceptLanguage: "nl-NL,nl;q=0.9,en;q=0.8",
    lat: 52.3676,
    lon: 4.9041,
    webrtc: "host",
  },
  ca: {
    label: "Canada",
    country: "CA",
    timezone: "America/Toronto",
    acceptLanguage: "en-CA,en;q=0.9,fr;q=0.6",
    lat: 43.6532,
    lon: -79.3832,
    webrtc: "host",
  },
  au: {
    label: "Australia",
    country: "AU",
    timezone: "Australia/Sydney",
    acceptLanguage: "en-AU,en;q=0.9",
    lat: -33.8688,
    lon: 151.2093,
    webrtc: "host",
  },
  jp: {
    label: "Japan",
    country: "JP",
    timezone: "Asia/Tokyo",
    acceptLanguage: "ja-JP,ja;q=0.9,en;q=0.7",
    lat: 35.6762,
    lon: 139.6503,
    webrtc: "host",
  },
  in: {
    label: "India",
    country: "IN",
    timezone: "Asia/Kolkata",
    acceptLanguage: "en-IN,en;q=0.9,hi;q=0.7",
    lat: 19.076,
    lon: 72.8777,
    webrtc: "host",
  },
  sg: {
    label: "Singapore",
    country: "SG",
    timezone: "Asia/Singapore",
    acceptLanguage: "en-SG,en;q=0.9",
    lat: 1.3521,
    lon: 103.8198,
    webrtc: "host",
  },
  br: {
    label: "Brazil",
    country: "BR",
    timezone: "America/Sao_Paulo",
    acceptLanguage: "pt-BR,pt;q=0.9,en;q=0.7",
    lat: -23.5505,
    lon: -46.6333,
    webrtc: "host",
  },
});

export const DEFAULT_REGION = "us-east";

export function regionFor(country) {
  if (!country) return null;
  const code = String(country).toUpperCase();
  return Object.keys(REGIONS).find((key) => REGIONS[key].country === code) ?? null;
}
