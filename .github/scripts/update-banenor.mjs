import fs from "node:fs";

const OUT_FILE = "banenor.json";
const HISTORY_FILE = "history.json";
const MAX_HISTORY_ENTRIES = 500;

const GRAPHQL_URL =
  process.env.ENTUR_GRAPHQL_URL ||
  "https://api.entur.io/journey-planner/v3/graphql";
const SIRI_ET_URL =
  process.env.BANENOR_SIRI_URL ||
  "https://api.entur.io/realtime/v1/rest/et?datasetId=VYG";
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

function normalizeLine(raw) {
  return String(raw || "").split(":").pop().trim().toUpperCase();
}

function findLastPassedStop(calls) {
  if (!Array.isArray(calls) || !calls.length) return null;
  const nowMs = Date.now();

  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i];
    const stopId = c?.quay?.stopPlace?.id || "";
    const stopName = c?.quay?.stopPlace?.name || "";
    if (stopId === OSLO_ID || /oslo\s*s/i.test(stopName)) continue;

    if (c.actualDepartureTime || c.actualArrivalTime) {
      return stopName;
    }

    const expTime =
      c.expectedDepartureTime ||
      c.expectedArrivalTime ||
      c.aimedDepartureTime ||
      c.aimedArrivalTime;
    if (expTime && new Date(expTime).getTime() <= nowMs) {
      return stopName;
    }
  }

  return null;
}

async function fetchVehicleRefsByJourney() {
  const map = new Map();
  if (!SIRI_ET_URL) return map;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(SIRI_ET_URL, {
      headers: {
        "ET-Client-Name": CLIENT_NAME,
        Accept: "application/xml, text/xml, application/json"
      },
      signal: controller.signal
    });
    if (!res.ok) return map;

    const text = await res.text();
    const blocks =
      text.match(
        /<(?:[a-z0-9]+:)?(?:EstimatedVehicleJourney|VehicleActivity)\b[\s\S]*?<\/(?:[a-z0-9]+:)?(?:EstimatedVehicleJourney|VehicleActivity)>/gi
      ) || [];

    for (const block of blocks) {
      const journeyRefs = [
        ...block.matchAll(
          /<(?:[a-z0-9]+:)?(?:DatedVehicleJourneyRef|VehicleJourneyRef)[^>]*>([^<]+)<\/(?:[a-z0-9]+:)?(?:DatedVehicleJourneyRef|VehicleJourneyRef)>/gi
        )
      ]
        .map((m) => m[1].trim())
        .filter(Boolean);

      const vehicleRefs = [
        ...block.matchAll(
          /<(?:[a-z0-9]+:)?VehicleRef[^>]*>([^<]+)<\/(?:[a-z0-9]+:)?VehicleRef>/gi
        )
      ]
        .map((m) => m[1].trim())
        .filter(Boolean);

      if (!journeyRefs.length || !vehicleRefs.length) continue;

      const keys = new Set();
      for (const jr of journeyRefs) {
        keys.add(jr);
        const cleanId = jr.split(":").pop();
        if (cleanId) {
          keys.add(cleanId);
          const trainNo = cleanId.match(/^(\d+)_/)?.[1];
          if (trainNo) keys.add(`TRAIN:${trainNo}`);
        }
      }

      for (const key of keys) {
        if (!map.has(key)) map.set(key, new Set());
        for (const v of vehicleRefs) map.get(key).add(v);
      }
    }
  } catch {
    // Faller trygt tilbake på spor/tid-matching ved nettverksfeil
  } finally {
    clearTimeout(timer);
  }

  return map;
}

function buildQuery(stopId, limit, arrivalDeparture = "departures") {
  return `{
    stopPlace(id: "${stopId}") {
      name
      estimatedCalls(
        timeRange: ${TIME_RANGE_SEC},
        numberOfDepartures: ${limit},
        includeCancelledTrips: true,
        arrivalDeparture: ${arrivalDeparture},
        whiteListedModes: [rail]
      ) {
        forAlighting
        forBoarding
        aimedArrivalTime
        expectedArrivalTime
        aimedDepartureTime
        expectedDepartureTime
        cancellation
        quay {
          id
          publicCode
        }
        destinationDisplay { frontText }
        serviceJourney {
          id
          journeyPattern {
            line {
              id
              publicCode
              transportMode
            }
          }
          estimatedCalls {
            aimedArrivalTime
            expectedArrivalTime
            actualArrivalTime
            aimedDepartureTime
            expectedDepartureTime
            actualDepartureTime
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

async function fetchStopCalls(stopId, limit, arrivalDeparture) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(GRAPHQL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "ET-Client-Name": CLIENT_NAME
      },
      body: JSON.stringify({
        query: buildQuery(stopId, limit, arrivalDeparture)
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fra Entur GraphQL (${stopId})`);
    }
    const json = await res.json();
    if (json.errors?.length) {
      throw new Error(`GraphQL-feil (${stopId}): ${json.errors[0].message}`);
    }
    return json.data?.stopPlace?.estimatedCalls || [];
  } finally {
    clearTimeout(timer);
  }
}

function isTargetCall(call) {
  const line = call?.serviceJourney?.journeyPattern?.line;
  const lineCode = normalizeLine(line?.publicCode || line?.id);
  return TARGET_LINES.has(lineCode);
}

function extractVehicleRefs(call, siriMap) {
  const refs = new Set();
  const raw = call?.serviceJourney?.id || "";
  const cleanId = raw.split(":").pop();
  const trainNo = cleanId?.match(/^(\d+)_/)?.[1];

  const lookupKeys = [raw, cleanId, trainNo ? `TRAIN:${trainNo}` : null];

  for (const key of lookupKeys) {
    if (!key || !siriMap) continue;
    const mapped = siriMap.get(key);
    if (mapped) {
      for (const v of mapped) refs.add(v);
    }
  }

  return refs;
}

function hasSharedVehicleRef(refsA, refsB) {
  for (const r of refsA) {
    if (refsB.has(r)) return true;
  }
  return false;
}

function matchIncomingTrain(dep, osloArrivals) {
  const depAimedMs = new Date(dep.aimed).getTime();
  const depExpMs = new Date(dep.expected).getTime();

  if (dep.vehicleRefs && dep.vehicleRefs.size > 0) {
    const byVehicle = osloArrivals
      .filter((a) => {
        if (!a.vehicleRefs || a.vehicleRefs.size === 0) return false;
        if (!hasSharedVehicleRef(dep.vehicleRefs, a.vehicleRefs)) return false;
        const arrExpMs = new Date(a.incomingExpectedArrival).getTime();
        const diffMin = (depExpMs - arrExpMs) / 60000;
        return diffMin >= 5 && diffMin <= 60;
      })
      .sort(
        (a, b) =>
          new Date(b.incomingExpectedArrival) -
          new Date(a.incomingExpectedArrival)
      );

    if (byVehicle.length) {
      return { ...byVehicle[0], matchType: "vehicleRef" };
    }
  }

  const byTrackAndTime = osloArrivals
    .filter((a) => {
      if (!dep.track || !a.track || dep.track !== a.track) return false;
      const arrAimedMs = new Date(a.incomingAimedArrival).getTime();
      const diffMin = (depAimedMs - arrAimedMs) / 60000;
      return diffMin >= 10 && diffMin <= 45;
    })
    .sort(
      (a, b) =>
        new Date(b.incomingAimedArrival) - new Date(a.incomingAimedArrival)
    );

  if (byTrackAndTime.length) {
    return { ...byTrackAndTime[0], matchType: "track+time" };
  }

  const byLineAndTime = osloArrivals
    .filter((a) => {
      if (a.incomingLine !== dep.line) return false;
      const arrAimedMs = new Date(a.incomingAimedArrival).getTime();
      const diffMin = (depAimedMs - arrAimedMs) / 60000;
      return diffMin >= 5 && diffMin <= 45;
    })
    .sort(
      (a, b) =>
        new Date(b.incomingAimedArrival) - new Date(a.incomingAimedArrival)
    );

  if (byLineAndTime.length) {
    return { ...byLineAndTime[0], matchType: "track+time" };
  }

  return null;
}

function updateHistoryFile(generatedAt, departures) {
  let existing = { entries: [] };
  if (fs.existsSync(HISTORY_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
      if (Array.isArray(parsed?.entries)) existing = parsed;
    } catch {
      existing = { entries: [] };
    }
  }

  const seen = new Set(
    existing.entries.map((e) => `${e.station}|${e.line}|${e.aimed}`)
  );

  const newEntries = [];
  for (const d of departures) {
    const key = `${d.station}|${d.line}|${d.aimed}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const delayMin = delayMinutes(d.aimed, d.expected);
    newEntries.push({
      recordedAt: generatedAt,
      station: d.station,
      line: d.line,
      aimed: d.aimed,
      expected: d.expected,
      delayMin,
      cancelled: Boolean(d.cancelled)
    });
  }

  const merged = [...existing.entries, ...newEntries]
    .sort((a, b) => new Date(b.aimed) - new Date(a.aimed))
    .slice(0, MAX_HISTORY_ENTRIES);

  const total = merged.length;
  const onTime = merged.filter(
    (e) => !e.cancelled && (e.delayMin === null || e.delayMin <= 3)
  ).length;
  const cancelled = merged.filter((e) => e.cancelled).length;
  const delayed = merged.filter(
    (e) => !e.cancelled && e.delayMin !== null && e.delayMin > 3
  ).length;
  const onTimePct = total > 0 ? Math.round((onTime / total) * 100) : null;

  const historyPayload = {
    updatedAt: generatedAt,
    summary: { total, onTime, delayed, cancelled, onTimePct },
    entries: merged
  };

  fs.writeFileSync(
    HISTORY_FILE,
    JSON.stringify(historyPayload, null, 2) + "\n",
    "utf8"
  );
}

async function main() {
  const [osloBothCalls, anebyDepCalls, siriMap] = await Promise.all([
    fetchStopCalls(OSLO_ID, 250, "both"),
    fetchStopCalls(ANEBY_ID, 80, "departures"),
    fetchVehicleRefsByJourney()
  ]);

  const osloArrivals = [];
  const osloArrivalKeys = new Set();
  const rawDepartures = [];
  const depKeys = new Set();

  for (const c of osloBothCalls) {
    if (!isTargetCall(c)) continue;

    const sj = c.serviceJourney;
    const lineCode = normalizeLine(
      sj?.journeyPattern?.line?.publicCode || sj?.journeyPattern?.line?.id
    );
    const track = String(c.quay?.publicCode || "").trim();
    const dest = String(c.destinationDisplay?.frontText || "").trim();
    const firstStop = sj?.estimatedCalls?.[0]?.quay?.stopPlace?.name || "";
    const vehicleRefs = extractVehicleRefs(c, siriMap);

    const aimedArr = c.aimedArrivalTime || c.expectedArrivalTime;
    const isIncoming =
      Boolean(aimedArr) &&
      c.forBoarding === false &&
      !/oslo\s*s/i.test(firstStop);

    if (isIncoming) {
      const expArr = c.expectedArrivalTime || aimedArr;
      const arrKey = `${sj?.id || ""}|${aimedArr}`;
      if (!osloArrivalKeys.has(arrKey)) {
        osloArrivalKeys.add(arrKey);
        osloArrivals.push({
          incomingLine: lineCode,
          incomingFrom: firstStop || "Gjøvikbanen",
          incomingLastPassed: findLastPassedStop(sj?.estimatedCalls),
          incomingAimedArrival: aimedArr,
          incomingExpectedArrival: expArr,
          incomingDelayMin: delayMinutes(aimedArr, expArr),
          track,
          vehicleRefs
        });
      }
    }

    const isOutgoing =
      Boolean(c.aimedDepartureTime || c.expectedDepartureTime) &&
      c.forBoarding !== false &&
      !/oslo\s*s/i.test(dest);

    if (isOutgoing) {
      const aimed = c.aimedDepartureTime || c.expectedDepartureTime;
      const expected = c.expectedDepartureTime || aimed;
      const depKey = `OSL|${sj?.id || ""}|${aimed}`;
      if (!depKeys.has(depKey)) {
        depKeys.add(depKey);
        rawDepartures.push({
          station: "OSL",
          line: lineCode,
          aimed,
          expected,
          track,
          cancelled: Boolean(c.cancellation),
          destination: dest,
          vehicleRef: sj?.id || null,
          vehicleRefs
        });
      }
    }
  }

  for (const c of anebyDepCalls) {
    if (!isTargetCall(c)) continue;
    const sj = c.serviceJourney;
    const lineCode = normalizeLine(
      sj?.journeyPattern?.line?.publicCode || sj?.journeyPattern?.line?.id
    );
    const aimed = c.aimedDepartureTime || c.expectedDepartureTime;
    const expected = c.expectedDepartureTime || aimed;
    if (!aimed) continue;

    const depKey = `ANB|${sj?.id || ""}|${aimed}`;
    if (depKeys.has(depKey)) continue;
    depKeys.add(depKey);

    rawDepartures.push({
      station: "ANB",
      line: lineCode,
      aimed,
      expected,
      track: String(c.quay?.publicCode || "").trim(),
      cancelled: Boolean(c.cancellation),
      destination: String(c.destinationDisplay?.frontText || "").trim(),
      vehicleRef: sj?.id || null,
      vehicleRefs: extractVehicleRefs(c, siriMap)
    });
  }

  const departures = rawDepartures
    .map((dep) => {
      const match =
        dep.station === "OSL"
          ? matchIncomingTrain(dep, osloArrivals)
          : null;

      return {
        station: dep.station,
        line: dep.line,
        aimed: dep.aimed,
        expected: dep.expected,
        track: dep.track,
        cancelled: dep.cancelled,
        destination: dep.destination,
        vehicleRef: dep.vehicleRef,
        incomingLine: match?.incomingLine || null,
        incomingFrom: match?.incomingFrom || null,
        incomingLastPassed: match?.incomingLastPassed || null,
        incomingAimedArrival: match?.incomingAimedArrival || null,
        incomingExpectedArrival: match?.incomingExpectedArrival || null,
        incomingDelayMin: match?.incomingDelayMin ?? null,
        incomingMatchType: match?.matchType || null
      };
    })
    .sort((a, b) => new Date(a.expected) - new Date(b.expected));

  const generatedAt = new Date().toISOString();
  const payload = {
    generatedAt,
    source: "Entur Journey Planner v3 (GraphQL arrivalDeparture: both) + SIRI ET",
    count: departures.length,
    departures
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2) + "\n", "utf8");
  updateHistoryFile(generatedAt, departures);

  const oslCount = departures.filter((d) => d.station === "OSL").length;
  const anbCount = departures.filter((d) => d.station === "ANB").length;
  const withIncoming = departures.filter((d) => d.incomingExpectedArrival).length;
  console.log(
    `Skrev ${OUT_FILE} og ${HISTORY_FILE}: ${departures.length} avganger (OSL: ${oslCount}, ANB: ${anbCount}, ankomster: ${osloArrivals.length}, med innkommende: ${withIncoming}, siriRefs: ${siriMap.size}).`
  );
}

main().catch((err) => {
  console.error("Feil i update-banenor.mjs:", err);
  process.exit(1);
});
