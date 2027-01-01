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
  return /gjøvik|jaren|roa|hakadal|nittedal|åneby|movatn|snertingdal|reinsvoll|raufoSS/i.test(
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

function extractIncomingFromJourney(calls, lineCode, depMs) {
  if (!Array.isArray(calls) || !calls.length) return null;

  const osloCalls = calls
    .filter((c) => c?.quay?.stopPlace?.id === OSLO_ID)
    .map((c) => {
      const aimedArr = c.aimedArrivalTime || c.aimedDepartureTime || null;
      const expArr = c.expectedArrivalTime || aimedArr || c.expectedDepartureTime || null;
      return {
        aimedArrival: aimedArr,
        expectedArrival: expArr,
        delayMin: delayMinutes(aimedArr, expArr)
      };
    })
    .filter((c) => c.expectedArrival);

  if (!osloCalls.length) return null;

  const firstStop = calls[0]?.quay?.stopPlace?.name || "";
  const isFromNorth = firstStop && !/oslo\s*s/i.test(firstStop);
  if (!isFromNorth) return null;

  const candidate = osloCalls
    .filter((c) => {
      const arrMs = new Date(c.expectedArrival).getTime();
      const diffMin = (depMs - arrMs) / 60000;
      return diffMin >= -5 && diffMin <= 120;
    })
    .sort((a, b) => new Date(b.expectedArrival) - new Date(a.expectedArrival))[0];

  if (!candidate) return null;

  return {
    incomingLine: lineCode,
    incomingFrom: firstStop,
    incomingAimedArrival: candidate.aimedArrival,
    incomingExpectedArrival: candidate.expectedArrival,
    incomingDelayMin: candidate.delayMin
  };
}

function mapDepartures(calls, stationCode) {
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
        ? extractIncomingFromJourney(sj?.estimatedCalls, lineCode || "R30", depMs)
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

  const departures = [
    ...mapDepartures(osloCalls, "OSL"),
    ...mapDepartures(anebyCalls, "ANB")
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
    `Skrev ${OUT_FILE}: ${departures.length} avganger (OSL: ${oslCount}, ANB: ${anbCount}, med innkommende: ${withIncoming}).`
  );
}

main().catch((err) => {
  console.error("Feil i update-banenor.mjs:", err);
  process.exit(1);
});
