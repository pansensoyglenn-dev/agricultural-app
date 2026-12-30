const FIELDS = {
  product:  [2, 80],
  price:    [1, 40],
  quantity: [1, 40],
  farmer:   [2, 80],
  address:  [5, 160],
  phone:    [7, 20],
  email:    [0, 120],
  details:  [0, 300],
};

const INSERT_COLS = [
  "product",
  "price",
  "quantity",
  "farmer",
  "address",
  "phone",
  "email",
  "details",
];

const PUBLIC_COLS = `id, ${INSERT_COLS.join(", ")}, created_at`;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const json = (data, status = 200, extraHeaders = {}) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });

const ADMIN_ACTIONS = new Map([
  ["approve", { sql: "UPDATE listings SET approved = 1 WHERE id = ?" }],
  ["hide",    { sql: "UPDATE listings SET approved = 0 WHERE id = ?" }],
  ["delete",  { sql: "DELETE FROM listings WHERE id = ?" }],
]);

function clean(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;

  if (typeof body.website === "string" && body.website.trim().length > 0) {
    return { honeypot: true };
  }

  const out = {};
  for (const [key, [min, max]] of Object.entries(FIELDS)) {
    const raw = typeof body[key] === "string" ? body[key].trim() : "";
    if (raw.length < min || raw.length > max) return null;
    out[key] = raw || null;
  }

  if (!/^[0-9+() \-]+$/.test(out.phone)) return null;

  if (out.email && !/^[^\s@&?]+@[^\s@&?]+\.[^\s@&?]+$/.test(out.email)) {
    return null;
  }

  if (body.consent !== true) return null;

  return out;
}

async function sameSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) {
    return false;
  }
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(bytesA, bytesB);
  }
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function readJson(request) {
  try {
    const data = await request.json();
    return { data, error: null };
  } catch {
    return { data: null, error: json({ error: "Invalid JSON" }, 400) };
  }
}

function extractAdminKey(request, body) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  return typeof body?.key === "string" ? body.key.trim() : "";
}

async function handleListings(request, env) {
  if (request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT ${PUBLIC_COLS} FROM listings WHERE approved = 1 ORDER BY id DESC LIMIT 500`
    ).all();
    return json(results);
  }

  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const { data: body, error } = await readJson(request);
  if (error) return error;

  const cleaned = clean(body);
  if (cleaned?.honeypot) return json({ ok: true }, 201);
  if (!cleaned) return json({ error: "Please check your entries" }, 400);

  const waiting = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM listings WHERE approved = 0"
  ).first();
  if ((waiting?.n ?? 0) >= 200) {
    return json(
      { error: "Too many listings waiting for review. Try again later." },
      429
    );
  }

  const placeholders = INSERT_COLS.map(() => "?").join(", ");
  await env.DB.prepare(
    `INSERT INTO listings (${INSERT_COLS.join(", ")}, approved) VALUES (${placeholders}, 0)`
  )
    .bind(...INSERT_COLS.map((col) => cleaned[col]))
    .run();

  return json({ ok: true }, 201);
}

async function handleAdmin(request, env) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const savedKey = typeof env.ADMIN_KEY === "string" ? env.ADMIN_KEY.trim() : "";
  if (!savedKey) {
    return json(
      { error: "Admin password is not set. Add ADMIN_KEY secret in Cloudflare." },
      503
    );
  }

  const { data: body, error } = await readJson(request);
  if (error) return error;

  const providedKey = extractAdminKey(request, body);
  if (!(await sameSecret(providedKey, savedKey))) {
    return json({ error: "Wrong password" }, 401);
  }

  if (body?.action !== undefined) {
    const spec = ADMIN_ACTIONS.get(body.action);
    if (!spec) {
      return json({ error: "Invalid action" }, 400);
    }

    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
      return json({ error: "Invalid listing id" }, 400);
    }

    await env.DB.prepare(spec.sql).bind(id).run();
  }

  const { results } = await env.DB.prepare(
    "SELECT * FROM listings ORDER BY approved ASC, id DESC LIMIT 500"
  ).all();

  return json(results);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS_HEADERS,
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    try {
      if (pathname === "/api/listings") {
        return await handleListings(request, env);
      }
      if (pathname === "/api/admin") {
        return await handleAdmin(request, env);
      }
      if (pathname.startsWith("/api/")) {
        return json({ error: "Not found" }, 404);
      }
      return await env.ASSETS.fetch(request);
    } catch (err) {
      console.error("Worker error:", err);
      return json({ error: "Internal server error" }, 500);
    }
  },
};
