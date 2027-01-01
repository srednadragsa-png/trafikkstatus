import fs from "node:fs";

const OUT_FILE = "banenor.json";
const SIRI_URL =
  process.env.BANENOR_SIRI_URL ||
  "https://api.entur.io/realtime/v1/rest/et?datasetId=BNR";
const CLIENT_NAME = process.env.ENTUR_CLIENT_NAME || "privat-aneby-togstatus";

const OSLO_STOP_RE = /(?:StopPlace[:_]?|Quay[:_]?|NR:)?59872\b|oslo\s*s\b|\bosl\b/i;
const ANEBY_STOP_RE = /(?:StopPlace[:_]?|Quay[:_]?|NR:)?502\b|åneby\b|\banb\b/i;
const TARGET_LINE_RE = /^(?:R)?3[01](?:X|E)?$/i;

function decodeXml(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function getTag(block, tagName) {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`,
    "i"
  );
  const m = block.match(re);
  return m ? decodeXml(m[1]) : "";
}

function getAllBlocks(xml, tagName) {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>[\\s\\S]*?<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`,
    "gi"
  );
  return xml.match(re) || [];
}

function normalizeLineCode(raw) {
  const tail = String(raw || "").split(":").pop().trim().toUpperCase();
  return tail.replace(/\s+/g, "");
}

function isTargetLine(lineCode, lineRef) {
  if (TARGET_LINE_RE.test(lineCode)) return true;
  const refTail = normalizeLineCode(lineRef);
  return TARGET_LINE_RE.test(refTail) || /(?:^|[:_-])R?3[01]\b/i.test(String(lineRef || ""));
}

function delayMinutes(aimedIso, expectedIso) {
  if (!aimedIso || !expectedIso) return null;
  const a = new Date(aimedIso).getTime();
  const e = new Date(expectedIso).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(e)) return null;
  return Math.round((e - a) / 60000);
}

function stationCodeOf(stopPointRef, stopPointName) {
  const combined = `${stopPointRef} ${stopPointName}`;
  if (OSLO_STOP_RE.test(combined)) return "OSL";
  if (ANEBY_STOP_RE.test(combined)) return "ANB";
  return null;
}

async function fetchSiriXml() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(SIRI_URL, {
      headers: {
        "ET-Client-Name": CLIENT_NAME,
        "Accept": "application/xml, text/xml, application/json"
      },
      signal: controller.signal
    });
    console.log(`SIRI HTTP ${res.status} fra ${SIRI_URL}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} fra SIRI-ET (${SIRI_URL})`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const rawBody = await fetchSiriXml();
  const preview = rawBody.slice(0, 350).replace(/\s+/g, " ");
  console.log(`Payload lengde: ${rawBody.length} tegn | start: ${preview}`);

  let journeys = getAllBlocks(rawBody, "EstimatedVehicleJourney");
  if (!journeys.length) {
    journeys = getAllBlocks(rawBody, "VehicleJourney");
  }
  console.log(`Fant ${journeys.length} journey-blokker.`);

  const seenLines = new Map();
  const seenStopRefs = new Map();
  let matchedStationCalls = 0;

  const arrivalsByVehicle = new Map();
  const rawDepartures = [];

  for (const j of journeys) {
    const lineRef = getTag(j, "LineRef");
    const pubLine = getTag(j, "PublishedLineName");
    const lineCode = normalizeLineCode(pubLine || lineRef);
    const vehicleRef = (getTag(j, "VehicleRef") || getTag(j, "FramedVehicleJourneyRef")).trim();
    const originName = getTag(j, "OriginName");
    const destinationName = getTag(j, "DestinationName");
    const journeyCancelled = /^true$/i.test(getTag(j, "Cancellation"));

    if (lineCode) {
      seenLines.set(lineCode, (seenLines.get(lineCode) || 0) + 1);
    }

    const calls = [
      ...getAllBlocks(j, "EstimatedCall"),
      ...getAllBlocks(j, "RecordedCall")
    ];
    if (!calls.length) continue;

    for (const c of calls) {
      const stopRef = getTag(c, "StopPointRef");
      const stopName = getTag(c, "StopPointName");
      const station = stationCodeOf(stopRef, stopName);

      if (stopRef && seenStopRefs.size < 40 && (station || /59872|502|oslo|åneby/i.test(`${stopRef} ${stopName}`))) {
        const key = `${station || "?"}:${stopRef}:${stopName}`;
        seenStopRefs.set(key, (seenStopRefs.get(key) || 0) + 1);
      }

      if (!station) continue;
      matchedStationCalls++;

      const aimedArr = getTag(c, "AimedArrivalTime");
      const expArr = getTag(c, "ExpectedArrivalTime") || aimedArr;
      const aimedDep = getTag(c, "AimedDepartureTime");
      const expDep = getTag(c, "ExpectedDepartureTime") || aimedDep;
      const track =
        getTag(c, "DeparturePlatformName") ||
        getTag(c, "ArrivalPlatformName") ||
        getTag(c, "PlatformName") ||
        "";
      const callCancel =
        journeyCancelled ||
        /cancelled/i.test(getTag(c, "DepartureStatus") || getTag(c, "ArrivalStatus"));

      if (station === "OSL" && vehicleRef && (aimedArr || expArr)) {
        const arrList = arrivalsByVehicle.get(vehicleRef) || [];
        arrList.push({
          vehicleRef,
          line: lineCode,
          from: originName || "",
          aimedArrival: aimedArr || expArr,
          expectedArrival: expArr || aimedArr,
          delayMin: delayMinutes(aimedArr, expArr)
        });
        arrivalsByVehicle.set(vehicleRef, arrList);
      }

      if (isTargetLine(lineCode, lineRef) && (aimedDep || expDep)) {
        rawDepartures.push({
          station,
          line: lineCode || "R30",
          aimed: aimedDep || expDep,
          expected: expDep || aimedDep,
          track,
          cancelled: callCancel,
          destination: destinationName || "",
          vehicleRef: vehicleRef || null
        });
      }
    }
  }

  const topLines = [...seenLines.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
  console.log("Topp linjer i feed:", JSON.stringify(topLines));
  console.log("Treff på OSL/ANB stopp-kall:", matchedStationCalls);
  console.log("Eksempel stopp-refs:", JSON.stringify([...seenStopRefs.entries()].slice(0, 12)));

  const departures = rawDepartures
    .map((dep) => {
      let incoming = null;
      if (dep.station === "OSL" && dep.vehicleRef && arrivalsByVehicle.has(dep.vehicleRef)) {
        const depMs = new Date(dep.expected || dep.aimed).getTime();
        const candidates = arrivalsByVehicle
          .get(dep.vehicleRef)
          .filter((a) => {
            const arrMs = new Date(a.expectedArrival || a.aimedArrival).getTime();
            const diffMin = (depMs - arrMs) / 60000;
            return diffMin >= -5 && diffMin <= 120;
          })
          .sort((a, b) => new Date(b.expectedArrival) - new Date(a.expectedArrival));
        if (candidates.length) {
          incoming = candidates[0];
        }
      }

      return {
        station: dep.station,
        line: dep.line,
        aimed: dep.aimed,
        expected: dep.expected,
        track: dep.track,
        cancelled: dep.cancelled,
        destination: dep.destination,
        vehicleRef: dep.vehicleRef,
        incomingLine: incoming?.line || null,
        incomingFrom: incoming?.from || null,
        incomingAimedArrival: incoming?.aimedArrival || null,
        incomingExpectedArrival: incoming?.expectedArrival || null,
        incomingDelayMin: incoming?.delayMin ?? null
      };
    })
    .sort((a, b) => new Date(a.expected) - new Date(b.expected));

  const payload = {
    generatedAt: new Date().toISOString(),
    source: "Bane NOR / Entur SIRI-ET",
    count: departures.length,
    departures
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2) + "\n", "utf8");
  const withIncoming = departures.filter((d) => d.incomingExpectedArrival).length;
  console.log(`Skrev ${OUT_FILE}: ${departures.length} avganger (${withIncoming} med innkommende tog koblet).`);
}

main().catch((err) => {
  console.error("Feil i update-banenor.mjs:", err);
  process.exit(1);
});
