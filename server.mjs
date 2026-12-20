import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(rootDir, "public");
const envPath = path.join(rootDir, ".env");
const garminBase = "https://personal.connectapi.garmin.com";
const port = Number(process.env.PORT) || 3000;

const tokenCache = {
  key: "",
  token: "",
  exp: 0,
};
const routeCache = new Map();
const routeInflight = new Map();

function parseEnvFile(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function readApiKey() {
  if (fs.existsSync(envPath)) {
    const values = parseEnvFile(fs.readFileSync(envPath, "utf8"));
    if (values.GARMIN_API_KEY) return values.GARMIN_API_KEY.trim();
  }
  return (process.env.GARMIN_API_KEY || "").trim();
}

function jwtExpiry(token) {
  const parts = token.split(".");
  if (parts.length < 2) return 0;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return Number(payload.exp) || 0;
  } catch {
    return 0;
  }
}

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function exchangeToken(apiKey) {
  const response = await fetch(
    `${garminBase}/personalapitoken-service/personal-api/personal-api-key/token`,
    {
      method: "POST",
      headers: {
        Authorization: `ApiKey ${apiKey}`,
        Accept: "text/plain, application/json",
      },
    },
  );
  const body = (await response.text()).trim();
  if (!response.ok || !body || body.startsWith("{") || body.startsWith("[")) {
    throw httpError(
      "Garmin refused the API key. Check GARMIN_API_KEY in the .env file.",
      response.ok ? 502 : response.status,
    );
  }

  tokenCache.key = apiKey;
  tokenCache.token = body;
  tokenCache.exp = jwtExpiry(body) || Math.floor(Date.now() / 1000) + 23 * 60 * 60;
  return body;
}

async function getToken(force = false) {
  const apiKey = readApiKey();
  if (!apiKey) {
    throw httpError(
      "Add your personal API key to a .env file as GARMIN_API_KEY=your-key, then reload this page.",
      400,
    );
  }

  const stillValid =
    !force &&
    tokenCache.token &&
    tokenCache.key === apiKey &&
    tokenCache.exp * 1000 > Date.now() + 60 * 60 * 1000;

  if (stillValid) return tokenCache.token;
  return exchangeToken(apiKey);
}

async function garminGet(pathname, params, allowRetry = true) {
  const token = await getToken(false);
  const url = new URL(pathname, garminBase);
  for (const [key, value] of params.entries()) url.searchParams.set(key, value);

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });

  if (response.status === 401 && allowRetry) {
    await getToken(true);
    return garminGet(pathname, params, false);
  }

  const text = await response.text();
  if (!response.ok) {
    throw httpError(`Garmin returned ${response.status} while loading activities.`, response.status);
  }

  if (!text) return [];
  const data = JSON.parse(text);
  if (!Array.isArray(data)) {
    throw httpError("Garmin returned an unexpected activities payload.", 502);
  }
  return data;
}

function unzipFit(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw httpError("Activity file is not a zip archive.", 502);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  const directorySize = buffer.readUInt32LE(eocd + 12);
  let cursor = directoryOffset;
  const directoryEnd = directoryOffset + directorySize;

  while (cursor + 46 <= directoryEnd && cursor < buffer.length) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    cursor += 46 + nameLength + extraLength + commentLength;
    if (!name.toLowerCase().endsWith(".fit")) continue;

    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) return compressed;
    if (method === 8) return zlib.inflateRawSync(compressed);
    throw httpError("Activity file uses an unsupported compression method.", 502);
  }

  throw httpError("Activity file does not contain a FIT track.", 502);
}

function fitRoutePoints(fit) {
  if (fit.length < 14 || fit.subarray(8, 12).toString("ascii") !== ".FIT") return [];
  const headerSize = fit[0];
  const dataSize = fit.readUInt32LE(4);
  let offset = headerSize;
  const end = Math.min(fit.length, headerSize + dataSize);
  const definitions = new Map();
  const points = [];

  while (offset < end) {
    const header = fit[offset];
    offset += 1;
    const compressed = (header & 0x80) !== 0;
    const localType = compressed ? (header >> 5) & 0x03 : header & 0x0f;
    const isDefinition = !compressed && (header & 0x40) !== 0;

    if (isDefinition) {
      if (offset + 5 > end) break;
      const littleEndian = fit[offset + 1] === 0;
      const messageNumber = littleEndian ? fit.readUInt16LE(offset + 2) : fit.readUInt16BE(offset + 2);
      const fieldCount = fit[offset + 4];
      offset += 5;
      const fields = [];
      for (let index = 0; index < fieldCount; index += 1) {
        if (offset + 3 > end) return points;
        fields.push({ number: fit[offset], size: fit[offset + 1] });
        offset += 3;
      }
      if (header & 0x20) {
        if (offset >= end) break;
        const developerCount = fit[offset];
        offset += 1 + developerCount * 3;
      }
      definitions.set(localType, { littleEndian, messageNumber, fields });
      continue;
    }

    const definition = definitions.get(localType);
    if (!definition) break;
    let latitude = null;
    let longitude = null;
    for (const field of definition.fields) {
      if (offset + field.size > end) return points;
      if (definition.messageNumber === 20 && field.number === 0 && field.size >= 4) {
        latitude = definition.littleEndian ? fit.readInt32LE(offset) : fit.readInt32BE(offset);
      } else if (definition.messageNumber === 20 && field.number === 1 && field.size >= 4) {
        longitude = definition.littleEndian ? fit.readInt32LE(offset) : fit.readInt32BE(offset);
      }
      offset += field.size;
    }
    if (latitude == null || longitude == null) continue;
    if (latitude === 0x7fffffff || longitude === 0x7fffffff) continue;
    points.push({
      lat: latitude * (180 / 2147483648),
      lon: longitude * (180 / 2147483648),
    });
  }

  return points;
}

function simplifyRoute(points, maxPoints = 72) {
  if (points.length <= maxPoints) {
    return points.map(roundPoint);
  }
  const step = (points.length - 1) / (maxPoints - 1);
  const simplified = [];
  for (let index = 0; index < maxPoints; index += 1) {
    simplified.push(roundPoint(points[Math.round(index * step)]));
  }
  return simplified;
}

function roundPoint(point) {
  return {
    lat: Math.round(point.lat * 1e5) / 1e5,
    lon: Math.round(point.lon * 1e5) / 1e5,
  };
}

async function garminBytes(pathname, allowRetry = true) {
  const token = await getToken(false);
  const response = await fetch(new URL(pathname, garminBase), {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "*/*",
    },
  });
  if (response.status === 401 && allowRetry) {
    await getToken(true);
    return garminBytes(pathname, false);
  }
  if (!response.ok) {
    throw httpError(`Garmin returned ${response.status} while loading the route.`, response.status);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function loadRoute(activityId) {
  if (routeCache.has(activityId)) return routeCache.get(activityId);
  const existing = routeInflight.get(activityId);
  if (existing) return existing;

  const pending = garminBytes(`/download-service/files/activity/${activityId}`)
    .then((archive) => simplifyRoute(fitRoutePoints(unzipFit(archive))))
    .then((points) => {
      routeCache.set(activityId, points);
      routeInflight.delete(activityId);
      return points;
    })
    .catch((error) => {
      routeInflight.delete(activityId);
      if (error.status === 404) {
        routeCache.set(activityId, []);
        return [];
      }
      throw error;
    });

  routeInflight.set(activityId, pending);
  return pending;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/api/activities") {
    try {
      const start = Math.max(0, Number.parseInt(url.searchParams.get("start") || "0", 10) || 0);
      const requested = Number.parseInt(url.searchParams.get("limit") || "100", 10) || 100;
      const limit = Math.min(100, Math.max(1, requested));
      const activities = await garminGet(
        "/activitylist-service/activities/search/activities",
        new URLSearchParams({ start: String(start), limit: String(limit) }),
      );
      sendJson(res, 200, activities);
    } catch (error) {
      sendJson(res, error.status || 502, {
        error: error.message || "Could not load activities.",
      });
    }
    return;
  }

  const routeMatch = url.pathname.match(/^\/api\/activities\/(\d+)\/route$/);
  if (req.method === "GET" && routeMatch) {
    try {
      const points = await loadRoute(routeMatch[1]);
      sendJson(res, 200, { points });
    } catch (error) {
      sendJson(res, error.status || 502, {
        error: error.message || "Could not load the route.",
      });
    }
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  if (url.pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  const relative = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
  const filePath = path.resolve(publicDir, relative);
  const publicRoot = path.resolve(publicDir);
  if (filePath !== publicRoot && !filePath.startsWith(publicRoot + path.sep)) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    res.writeHead(200, { "Content-Type": contentType(filePath), "Cache-Control": "no-store" });
    res.end(data);
  });
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${port} is already in use.`);
    process.exit(1);
  }
  console.error(error);
  process.exit(1);
});

server.listen(port, () => {
  console.log(`Garmin activities at http://localhost:${port}`);
});
