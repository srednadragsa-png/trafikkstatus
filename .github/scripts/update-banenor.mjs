import fs from "node:fs";

const OUT_FILE = "banenor.json";
const GRAPHQL_URL =
  process.env.ENTUR_GRAPHQL_URL ||
  "https://api.entur.io/journey-planner/v3/graphql";
const CLIENT_NAME =
  process.env.ENTUR_CLIENT_NAME || "privat-aneby-togstatus";

const OSLO_ID = "NSR:StopPlace:59872";
const ANEBY_ID = "NSR:StopPlace:502";
const TIME_RANGE_SEC = 5 * 60 * 60;
const TARGET_LINES = new Set(["R30", "R31"]);

function delayMinutes(aimedIso, expectedIso) {
  if (!aimedIso || !expectedIso) return null;
  const a = new Date(aimedIso).getTime();
  const e = new Date(expectedIso).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(e)) return null;
  return Math.round((e - a) / 60000);
}

function isGjovikLineStop(name) {
  return /gjøvik|jaren|roa|hakadal|nittedal|åneby|movatn|snertingdal|reinsvoll|raufoss/i.test(
    String(name || "")
  );
}

function buildQuery(stopId, limit) {
  return `{
    stopPlace(id: "${stopId}") {
      name
      estimatedCalls(
        timeRange: ${TIME_RANGE_SEC},
        numberOfDepartures: ${limit},
        includeCancelledTrips: true,
        whiteListedModes: [rail, bus]
      ) {
        aimedArrivalTime
        expectedArrivalTime
        aimedDepartureTime
        expectedDepartureTime
        cancellation
        quay { publicCode }
        destinationDisplay { frontText }
        serviceJourney {
          id
          journeyPattern {
            line {
              publicCode
              transportMode
            }
          }
          estimatedCalls {
            aimedArrivalTime
            expectedArrivalTime
            aimedDepartureTime
            expectedDepartureTime
            quay {
              stopPlace {
                id
                name
              }
            }
          }
        }
      }
    }
  }`;
}

async function fetchStopCalls(stopId, limit) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(GRAPHQL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "ET-Client-Name": CLIENT_NAME
      },
      body: JSON.stringify({ query: buildQuery(stopId, limit) }),
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fra Entur GraphQL for ${stopId}`);
    }
    const json = await res.json();
    if (json.errors?.length) {
      throw new Error(`GraphQL-feil for ${stopId}: ${json.errors[0].message}`);
    }
    return json.data?.stopPlace?.estimatedCalls || [];
  } finally {
    clearTimeout(timer);
  }
}

function extractOsloArrivals(osloCalls, anebyCalls) {
  const arrivals = [];
  const seen = new Set();

  const register = (sj, fallbackFrom) => {
    if (!sj?.estimatedCalls?.length) return;
    const lineCode = String(sj?.journeyPattern?.line?.publicCode || "")
      .trim()
      .toUpperCase();
    if (!TARGET_LINES.has(lineCode)) return;

    const firstStop = sj.estimatedCalls[0]?.quay?.stopPlace?.name || fallbackFrom || "";
    if (!firstStop || /oslo\s*s/i.test(firstStop)) return;

    const osloCall = sj.estimatedCalls.find((c) => c?.quay?.stopPlace?.id === OSLO_ID);
    if (!osloCall) return;

    const aimedArr = osloCall.aimedArrivalTime || osloCall.aimedDepartureTime;
    const expArr = osloCall.expectedArrivalTime || aimedArr || osloCall.expectedDepartureTime;
    if (!expArr) return;

    const key = `${sj.id}|${aimedArr}`;
    if (seen.has(key)) return;
    seen.add(key);

    arrivals.push({
      serviceJourneyId: sj.id,
      incomingLine: lineCode,
      incomingFrom: firstStop,
      incomingAimedArrival: aimedArr || expArr,
      incomingExpectedArrival: expArr,
      incomingDelayMin: delayMinutes(aimedArr, expArr)
    });
  };

  for (const c of osloCalls) register(c.serviceJourney, "");
  for (const c of anebyCalls) register(c.serviceJourney, "Åneby/Gjøvik");

  return arrivals.sort(
    (a, b) => new Date(a.incomingExpectedArrival) - new Date(b.incomingExpectedArrival)
  );
}

function matchIncomingByTurnaround(depMs, depJourneyId, osloArrivals) {
  const candidates = osloArrivals.filter((a) => {
    if (a.serviceJourneyId === depJourneyId) return true;
    const arrMs = new Date(a.incomingExpectedArrival).getTime();
    const diffMin = (depMs - arrMs) / 60000;
    return diffMin >= 5 && diffMin <= 75;
  });

  if (!candidates.length) return null;
  return candidates[candidates.length - 1];
}

function mapDepartures(calls, stationCode, osloArrivals) {
  const seenKeys = new Set();
  const result = [];

  for (const c of calls) {
    const sj = c.serviceJourney;
    const lineCode = String(sj?.journeyPattern?.line?.publicCode || "")
      .trim()
      .toUpperCase();
    const dest = String(c.destinationDisplay?.frontText || "").trim();
    const isRail = sj?.journeyPattern?.line?.transportMode === "rail";

    if (!TARGET_LINES.has(lineCode) && !(isRail && isGjovikLineStop(dest))) {
      continue;
    }

    const aimed = c.aimedDepartureTime || c.expectedDepartureTime;
    const expected = c.expectedDepartureTime || c.aimedDepartureTime;
    if (!aimed && !expected) continue;

    const dedupeKey = `${stationCode}|${sj?.id || ""}|${aimed}|${dest}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const depMs = new Date(expected || aimed).getTime();
    const incoming =
      stationCode === "OSL"
        ? matchIncomingByTurnaround(depMs, sj?.id || "", osloArrivals)
        : null;

    result.push({
      station: stationCode,
      line: lineCode || "R30",
      aimed,
      expected,
      track: c.quay?.publicCode || "",
      cancelled: Boolean(c.cancellation),
      destination: dest,
      vehicleRef: sj?.id || null,
      incomingLine: incoming?.incomingLine || null,
      incomingFrom: incoming?.incomingFrom || null,
      incomingAimedArrival: incoming?.incomingAimedArrival || null,
      incomingExpectedArrival: incoming?.incomingExpectedArrival || null,
      incomingDelayMin: incoming?.incomingDelayMin ?? null
    });
  }

  return result;
}

async function main() {
  const [osloCalls, anebyCalls] = await Promise.all([
    fetchStopCalls(OSLO_ID, 200),
    fetchStopCalls(ANEBY_ID, 80)
  ]);

  const osloArrivals = extractOsloArrivals(osloCalls, anebyCalls);

  const departures = [
    ...mapDepartures(osloCalls, "OSL", osloArrivals),
    ...mapDepartures(anebyCalls, "ANB", osloArrivals)
  ].sort((a, b) => new Date(a.expected) - new Date(b.expected));

  const payload = {
    generatedAt: new Date().toISOString(),
    source: "Entur Journey Planner v3 (GraphQL)",
    count: departures.length,
    departures
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2) + "\n", "utf8");
  const oslCount = departures.filter((d) => d.station === "OSL").length;
  const anbCount = departures.filter((d) => d.station === "ANB").length;
  const withIncoming = departures.filter((d) => d.incomingExpectedArrival).length;
  console.log(
    `Skrev ${OUT_FILE}: ${departures.length} avganger (OSL: ${oslCount}, ANB: ${anbCount}, ankomster: ${osloArrivals.length}, med innkommende: ${withIncoming}).`
  );
}

main().catch((err) => {
  console.error("Feil i update-banenor.mjs:", err);
  process.exit(1);
});
