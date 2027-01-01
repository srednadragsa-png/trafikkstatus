import fs from "node:fs";

const OUT_FILE = "emissions-daily.json";
const ENDPOINT = "https://api.entur.io/journey-planner/v3/graphql";
const CLIENT_NAME = process.env.ENTUR_CLIENT_NAME || "privat-aneby-togstatus";
const TZ = "Europe/Oslo";

// Strekning Åneby <-> Oslo S er ca. 28 km (konservative fallback-estimater i g CO2e/km)
const DISTANCE_KM = 28;
const FACTORS_GRAMS_PER_KM = {
  train: 14,       // Elektrisk tog
  bus: 68,         // Buss for tog / rutebuss
  petrolCar: 175   // Sammenligning per personbil
};

const RAIL_STOPS = [
  { id: "NSR:StopPlace:59872", label: "OSL", limit: 200 }, // Oslo S
  { id: "NSR:StopPlace:502", label: "ANB", limit: 60 }     // Åneby
];

const BUS_LINES = new Set(["126", "390", "390E"]);
const EXCLUDE_ANEBY_DEST_RE = /hellerudhaugen|kongskog|brandbu|jaren|gran|lunner|hadeland|roå|movatn|gjelleråsen/i;
const TO_OSLO_DEST_RE = /oslo|bussterminalen|jernbanetorget|carl berner/i;

const BUS_STOPS = [
  { id: "NSR:StopPlace:4771", label: "BUS_ANB", limit: 120, direction: "toOslo" },
  { id: "NSR:StopPlace:58293", label: "BUS_TERM", limit: 800, direction: "osloHub" },
  { id: "NSR:StopPlace:58189", label: "BUS_CARL", limit: 600, direction: "osloHub" }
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchStopCalls(stopId, limit, modes = ["rail", "bus"]) {
  const modeList = modes.join(", ");
  const query = `{
    stopPlace(id: "${stopId}") {
      estimatedCalls(
        timeRange: 18000,
        numberOfDepartures: ${limit},
        includeCancelledTrips: true,
        whiteListedModes: [${modeList}]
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

function emptyRailState() {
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

function emptyBusState() {
  return {
    departuresOperated: 0,
    departuresCancelled: 0,
    totalCo2eKg: 0,
    byLine: {
      "126": { operated: 0, cancelled: 0, co2eKg: 0 },
      "390": { operated: 0, cancelled: 0, co2eKg: 0 },
      "390E": { operated: 0, cancelled: 0, co2eKg: 0 }
    }
  };
}

function summarizeRailDay(state) {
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

function summarizeBusDay(state) {
  const planned = state.departuresOperated + state.departuresCancelled;
  return {
    planned,
    operated: state.departuresOperated,
    cancelled: state.departuresCancelled,
    regularityPct: pct(state.departuresOperated, planned),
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
        totalCo2eKg: round1(prev.summary.totalCo2eKg || 0),
        busCo2eKg: round1(prev.bus?.summary?.totalCo2eKg || 0)
      };
    }
  }

  // Behold kun siste 7 dager i historikken
  const keepKeys = Object.keys(dailyHistory).sort().slice(-7);
  const trimmedHistory = {};
  for (const k of keepKeys) trimmedHistory[k] = dailyHistory[k];

  const seen = new Set(isSameDay && Array.isArray(prev.seenKeys) ? prev.seenKeys : []);

  const railState = isSameDay && prev?.summary && prev?.byLine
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
    : emptyRailState();

  const busState = isSameDay && prev?.bus?.summary && prev?.bus?.byLine
    ? {
        departuresOperated: prev.bus.summary.departuresOperated || 0,
        departuresCancelled: prev.bus.summary.departuresCancelled || 0,
        totalCo2eKg: prev.bus.summary.totalCo2eKg || 0,
        byLine: {
          "126": { ...(prev.bus.byLine["126"] || { operated: 0, cancelled: 0, co2eKg: 0 }) },
          "390": { ...(prev.bus.byLine["390"] || { operated: 0, cancelled: 0, co2eKg: 0 }) },
          "390E": { ...(prev.bus.byLine["390E"] || { operated: 0, cancelled: 0, co2eKg: 0 }) }
        }
      }
    : emptyBusState();

  const trainKg = (FACTORS_GRAMS_PER_KM.train * DISTANCE_KM) / 1000;
  const busKg = (FACTORS_GRAMS_PER_KM.bus * DISTANCE_KM) / 1000;
  const carReturnKg = round1((FACTORS_GRAMS_PER_KM.petrolCar * DISTANCE_KM * 2) / 1000);
  const trainReturnKg = round1(trainKg * 2);

  let addedRail = 0;
  let addedBus = 0;

  // --- 1. TOG (Oslo S og Åneby, inkl. buss for tog) ---
  for (const stop of RAIL_STOPS) {
    const calls = await fetchStopCalls(stop.id, stop.limit, ["rail", "bus"]);

    for (const c of calls) {
      const sjId = c.serviceJourney?.id;
      const aimed = c.aimedDepartureTime;
      if (!sjId || !aimed) continue;
      if (localDateOf(aimed) !== today) continue;

      const line = (c.serviceJourney?.journeyPattern?.line?.publicCode || "").trim().toUpperCase();
      const mode = c.serviceJourney?.journeyPattern?.line?.transportMode || "";
      const situations = extractSituations(c.situations);
      const busRepl = isReplacementBus(mode, situations);

      const isRelevant = line === "R30" || line === "R31" || (busRepl && /gjøvik|jaren|hakadal|åneby|oslo/i.test(c.destinationDisplay?.frontText || ""));
      if (!isRelevant) continue;

      const key = `${stop.label}|${sjId}|${aimed}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addedRail++;

      const bucket = busRepl
        ? railState.byLine.busReplacement
        : (line === "R31" ? railState.byLine.R31 : railState.byLine.R30);

      if (c.cancellation) {
        railState.departuresCancelled += 1;
        bucket.cancelled += 1;
      } else if (busRepl) {
        railState.departuresOperated += 1;
        railState.replacementBusDepartures += 1;
        railState.totalCo2eKg = round1(railState.totalCo2eKg + busKg);
        bucket.operated += 1;
        bucket.co2eKg = round1(bucket.co2eKg + busKg);
      } else {
        railState.departuresOperated += 1;
        railState.totalCo2eKg = round1(railState.totalCo2eKg + trainKg);
        bucket.operated += 1;
        bucket.co2eKg = round1(bucket.co2eKg + trainKg);
      }
    }
  }

  // --- 2. BUSS (126, 390, 390E) ---
  for (const stop of BUS_STOPS) {
    const calls = await fetchStopCalls(stop.id, stop.limit, ["bus"]);

    for (const c of calls) {
      const sjId = c.serviceJourney?.id;
      const aimed = c.aimedDepartureTime;
      if (!sjId || !aimed) continue;
      if (localDateOf(aimed) !== today) continue;

      const line = (c.serviceJourney?.journeyPattern?.line?.publicCode || "").trim().toUpperCase();
      if (!BUS_LINES.has(line)) continue;

      const dest = (c.destinationDisplay?.frontText || "").trim();
      if (line === "390" && /nittedal\s+sentrum/i.test(dest)) continue;
      if (stop.direction === "toOslo") {
        if (EXCLUDE_ANEBY_DEST_RE.test(dest) || !TO_OSLO_DEST_RE.test(dest)) continue;
      }

      const key = `${stop.label}|${sjId}|${aimed}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addedBus++;

      const bucket = busState.byLine[line] || busState.byLine["390"];

      if (c.cancellation) {
        busState.departuresCancelled += 1;
        bucket.cancelled += 1;
      } else {
        busState.departuresOperated += 1;
        busState.totalCo2eKg = round1(busState.totalCo2eKg + busKg);
        bucket.operated += 1;
        bucket.co2eKg = round1(bucket.co2eKg + busKg);
      }
    }
  }

  const todayRail = summarizeRailDay(railState);
  const todayBus = summarizeBusDay(busState);
  const allDays = [...Object.values(trimmedHistory), todayRail];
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
      departuresOperated: railState.departuresOperated,
      departuresCancelled: railState.departuresCancelled,
      replacementBusDepartures: railState.replacementBusDepartures,
      totalCo2eKg: round1(railState.totalCo2eKg),
      referencePerPassengerReturnKg: {
        train: trainReturnKg,
        petrolCar: carReturnKg
      }
    },
    regularity: {
      today: todayRail,
      last7Days: {
        daysCount: allDays.length,
        planned: weekPlanned,
        trainOperated: weekTrainOp,
        regularityPct: pct(weekTrainOp, weekPlanned)
      }
    },
    dailyHistory: trimmedHistory,
    byLine: railState.byLine,
    bus: {
      summary: {
        departuresOperated: busState.departuresOperated,
        departuresCancelled: busState.departuresCancelled,
        totalCo2eKg: round1(busState.totalCo2eKg)
      },
      regularity: todayBus,
      byLine: busState.byLine
    },
    seenKeys: [...seen].slice(-4000)
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(
    `Oppdatert ${OUT_FILE} for ${today} (+${addedRail} tog, +${addedBus} buss | tog-reg ${todayRail.regularityPct}% | buss ${todayBus.totalCo2eKg} kg CO2e).`
  );
}

main().catch((err) => {
  console.error("Feil i update-emissions.mjs:", err);
  process.exit(1);
});
