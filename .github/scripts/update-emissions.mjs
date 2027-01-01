import fs from "node:fs";

const OUT_FILE = "emissions-daily.json";
const ENDPOINT = "https://api.entur.io/journey-planner/v3/graphql";
const CLIENT_NAME = process.env.ENTUR_CLIENT_NAME || "privat-aneby-togstatus";
const TZ = "Europe/Oslo";

// Strekning Åneby <-> Oslo S er ca. 28 km (konservative fallback-estimater i g CO2e/km)
const DISTANCE_KM = 28;
const FACTORS_GRAMS_PER_KM = {
  train: 14,       // Elektrisk tog
  bus: 68,         // Buss for tog / dieselbuss
  petrolCar: 175   // Sammenligning per personbil
};

const STOPS = [
  { id: "NSR:StopPlace:59872", label: "OSL", limit: 200 }, // Oslo S
  { id: "NSR:StopPlace:502", label: "ANB", limit: 60 }     // Åneby
];

const today = new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(new Date());

function localDateOf(iso) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(new Date(iso));
}

function round1(num) {
  return Math.round(num * 10) / 10;
}

function pct(part, total) {
  if (!total) return 100.0;
  return Math.round((part / total) * 1000) / 10;
}

function isReplacementBus(transportMode, situations) {
  const m = (transportMode || "").toLowerCase();
  if (m === "bus" || m === "coach") return true;
  const text = (situations || []).join(" ").toLowerCase();
  return /buss for tog|erstattet med buss|erstatningsbuss|replacement/i.test(text);
}

function extractSituations(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((s) => s?.summary?.[0]?.value || s?.description?.[0]?.value || "")
    .map((t) => t.trim())
    .filter(Boolean);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchStopCalls(stopId, limit) {
  const query = `{
    stopPlace(id: "${stopId}") {
      estimatedCalls(
        timeRange: 18000,
        numberOfDepartures: ${limit},
        includeCancelledTrips: true,
        whiteListedModes: [rail, bus]
      ) {
        aimedDepartureTime
        expectedDepartureTime
        cancellation
        destinationDisplay { frontText }
        situations {
          summary { value }
          description { value }
        }
        serviceJourney {
          id
          journeyPattern {
            line {
              publicCode
              transportMode
            }
          }
        }
      }
    }
  }`;

  const res = await fetchWithTimeout(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "ET-Client-Name": CLIENT_NAME
    },
    body: JSON.stringify({ query })
  });

  if (!res.ok) throw new Error(`Entur HTTP ${res.status} for ${stopId}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data?.stopPlace?.estimatedCalls || [];
}

function loadPrevious() {
  if (!fs.existsSync(OUT_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(OUT_FILE, "utf8"));
  } catch {
    return null;
  }
}

function emptyState() {
  return {
    departuresOperated: 0,
    departuresCancelled: 0,
    replacementBusDepartures: 0,
    totalCo2eKg: 0,
    byLine: {
      R30: { operated: 0, cancelled: 0, co2eKg: 0 },
      R31: { operated: 0, cancelled: 0, co2eKg: 0 },
      busReplacement: { operated: 0, cancelled: 0, co2eKg: 0 }
    }
  };
}

function summarizeDay(state) {
  const trainOperated = Math.max(0, state.departuresOperated - state.replacementBusDepartures);
  const planned = state.departuresOperated + state.departuresCancelled;
  return {
    planned,
    trainOperated,
    cancelled: state.departuresCancelled,
    busRepl: state.replacementBusDepartures,
    regularityPct: pct(trainOperated, planned),
    totalCo2eKg: round1(state.totalCo2eKg)
  };
}

async function main() {
  const prev = loadPrevious();
  const isSameDay = prev?.date === today;

  const dailyHistory = (prev?.dailyHistory && typeof prev.dailyHistory === "object")
    ? { ...prev.dailyHistory }
    : {};

  // Ved datobyttet: arkiver gårsdagen i dailyHistory
  if (prev?.date && prev.date !== today && prev.summary) {
    const prevTrainOp = Math.max(0, (prev.summary.departuresOperated || 0) - (prev.summary.replacementBusDepartures || 0));
    const prevPlanned = (prev.summary.departuresOperated || 0) + (prev.summary.departuresCancelled || 0);
    if (prevPlanned > 0) {
      dailyHistory[prev.date] = {
        planned: prevPlanned,
        trainOperated: prevTrainOp,
        cancelled: prev.summary.departuresCancelled || 0,
        busRepl: prev.summary.replacementBusDepartures || 0,
        regularityPct: pct(prevTrainOp, prevPlanned),
        totalCo2eKg: round1(prev.summary.totalCo2eKg || 0)
      };
    }
  }

  // Behold kun siste 7 dager i historikken
  const keepKeys = Object.keys(dailyHistory).sort().slice(-7);
  const trimmedHistory = {};
  for (const k of keepKeys) trimmedHistory[k] = dailyHistory[k];

  const seen = new Set(isSameDay && Array.isArray(prev.seenKeys) ? prev.seenKeys : []);
  const state = isSameDay && prev?.summary && prev?.byLine
    ? {
        departuresOperated: prev.summary.departuresOperated || 0,
        departuresCancelled: prev.summary.departuresCancelled || 0,
        replacementBusDepartures: prev.summary.replacementBusDepartures || 0,
        totalCo2eKg: prev.summary.totalCo2eKg || 0,
        byLine: {
          R30: { ...(prev.byLine.R30 || { operated: 0, cancelled: 0, co2eKg: 0 }) },
          R31: { ...(prev.byLine.R31 || { operated: 0, cancelled: 0, co2eKg: 0 }) },
          busReplacement: { ...(prev.byLine.busReplacement || { operated: 0, cancelled: 0, co2eKg: 0 }) }
        }
      }
    : emptyState();

  const nowMs = Date.now();
  const trainKg = (FACTORS_GRAMS_PER_KM.train * DISTANCE_KM) / 1000;
  const busKg = (FACTORS_GRAMS_PER_KM.bus * DISTANCE_KM) / 1000;
  const carReturnKg = round1((FACTORS_GRAMS_PER_KM.petrolCar * DISTANCE_KM * 2) / 1000);
  const trainReturnKg = round1(trainKg * 2);

  let added = 0;

  for (const stop of STOPS) {
    const calls = await fetchStopCalls(stop.id, stop.limit);

    for (const c of calls) {
      const sjId = c.serviceJourney?.id;
      const aimed = c.aimedDepartureTime;
      const expected = c.expectedDepartureTime || aimed;
      if (!sjId || !aimed) continue;

      if (localDateOf(aimed) !== today) continue;
      if (new Date(expected).getTime() > nowMs) continue;

      const line = (c.serviceJourney?.journeyPattern?.line?.publicCode || "").trim().toUpperCase();
      const mode = c.serviceJourney?.journeyPattern?.line?.transportMode || "";
      const situations = extractSituations(c.situations);
      const busRepl = isReplacementBus(mode, situations);

      const isRelevant = line === "R30" || line === "R31" || (busRepl && /gjøvik|jaren|hakadal|åneby|oslo/i.test(c.destinationDisplay?.frontText || ""));
      if (!isRelevant) continue;

      const key = `${stop.label}|${sjId}|${aimed}`;
      if (seen.has(key)) continue;
      seen.add(key);
      added++;

      const bucket = busRepl
        ? state.byLine.busReplacement
        : (line === "R31" ? state.byLine.R31 : state.byLine.R30);

      if (c.cancellation) {
        state.departuresCancelled += 1;
        bucket.cancelled += 1;
      } else if (busRepl) {
        state.departuresOperated += 1;
        state.replacementBusDepartures += 1;
        state.totalCo2eKg = round1(state.totalCo2eKg + busKg);
        bucket.operated += 1;
        bucket.co2eKg = round1(bucket.co2eKg + busKg);
      } else {
        state.departuresOperated += 1;
        state.totalCo2eKg = round1(state.totalCo2eKg + trainKg);
        bucket.operated += 1;
        bucket.co2eKg = round1(bucket.co2eKg + trainKg);
      }
    }
  }

  const todayStats = summarizeDay(state);
  const allDays = [...Object.values(trimmedHistory), todayStats];
  const weekPlanned = allDays.reduce((sum, d) => sum + (d.planned || 0), 0);
  const weekTrainOp = allDays.reduce((sum, d) => sum + (d.trainOperated || 0), 0);

  const payload = {
    date: today,
    timezone: TZ,
    generatedAt: new Date().toISOString(),
    source: "Entur Journey Planner v3 + estimerte utslippsfaktorer (g CO2e/km)",
    distanceKm: DISTANCE_KM,
    factorsGramsPerKm: FACTORS_GRAMS_PER_KM,
    summary: {
      departuresOperated: state.departuresOperated,
      departuresCancelled: state.departuresCancelled,
      replacementBusDepartures: state.replacementBusDepartures,
      totalCo2eKg: round1(state.totalCo2eKg),
      referencePerPassengerReturnKg: {
        train: trainReturnKg,
        petrolCar: carReturnKg
      }
    },
    regularity: {
      today: todayStats,
      last7Days: {
        daysCount: allDays.length,
        planned: weekPlanned,
        trainOperated: weekTrainOp,
        regularityPct: pct(weekTrainOp, weekPlanned)
      }
    },
    dailyHistory: trimmedHistory,
    byLine: state.byLine,
    seenKeys: [...seen].slice(-2000)
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(`Oppdatert ${OUT_FILE} for ${today} (+${added} nye avganger, ${todayStats.regularityPct}% tog-regularitet).`);
}

main().catch((err) => {
  console.error("Feil i update-emissions.mjs:", err);
  process.exit(1);
});
