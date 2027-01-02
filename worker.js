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

const ORDER_ACTIONS = new Map([
  ["confirm",   { sql: "UPDATE orders SET status = 'confirmed' WHERE id = ?" }],
  ["complete",  { sql: "UPDATE orders SET status = 'completed' WHERE id = ?" }],
  ["mark_paid", { sql: "UPDATE orders SET payment_status = 'paid' WHERE id = ?" }],
  ["delete",    { sql: "DELETE FROM orders WHERE id = ?" }],
]);

const MEMBER_ACTIONS = new Map([
  ["activate", { sql: "UPDATE members SET status = 'active' WHERE id = ?" }],
  ["suspend",  { sql: "UPDATE members SET status = 'pending' WHERE id = ?" }],
  ["delete",   { sql: "DELETE FROM members WHERE id = ?" }],
]);

const ALLOWED_COURIERS = new Set([
  "J&T Express",
  "Lalamove",
  "Other",
  "I will pick them up",
]);

const ALLOWED_PAYMENTS = new Set(["cod", "gcash", "paypal"]);

// 0975..., +63 975... and spaced or dashed numbers are the same phone.
function normalizePhone(value) {
  const digits = String(value ?? "").replace(/[^0-9]/g, "");
  return /^639\d{9}$/.test(digits) ? "0" + digits.slice(2) : digits;
}

const PHONE_SQL =
  "replace(replace(replace(replace(replace(phone,' ',''),'-',''),'(',''),')',''),'+63','0')";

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

async function requireActiveMember(env, phone, role) {
  const normalized = typeof phone === "string" ? phone.trim() : "";
  if (!normalized) {
    return { ok: false, error: "Phone number is required." };
  }

  const member = await env.DB.prepare(
    `SELECT id, role, status FROM members WHERE ${PHONE_SQL} = ?`
  ).bind(normalizePhone(normalized)).first();

  if (!member) {
    return {
      ok: false,
      error: `Only registered ${role}s can continue. Please register for free first.`,
    };
  }

  if (member.role !== role) {
    return {
      ok: false,
      error: `This phone number is registered as a ${member.role}, not a ${role}.`,
    };
  }

  if (member.status !== "active") {
    return {
      ok: false,
      error: `Your ${role} registration is still waiting for approval.`,
    };
  }

  return { ok: true, member };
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

  const authFarmer = await requireActiveMember(env, cleaned.phone, "farmer");
  if (!authFarmer.ok) {
    return json({ error: authFarmer.error }, 403);
  }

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

async function handleOrders(request, env) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const { data: body, error } = await readJson(request);
  if (error) return error;

  const buyerName = typeof body?.buyer_name === "string" ? body.buyer_name.trim() : "";
  const phone = typeof body?.phone === "string" ? body.phone.trim() : "";
  const address = typeof body?.address === "string" ? body.address.trim() : "";
  const landmark = typeof body?.landmark === "string" ? body.landmark.trim() : null;
  const product = typeof body?.product === "string" ? body.product.trim() : "";
  const quantity = Number(body?.quantity);
  const unitPrice = Number(body?.unit_price ?? 0);
  const totalCost = Number(body?.total_cost);
  const courierType = typeof body?.courier_type === "string" ? body.courier_type.trim() : "";
  const courierOther = typeof body?.courier_other === "string" ? body.courier_other.trim() : null;
  const paymentMethod = typeof body?.payment_method === "string" ? body.payment_method.trim().toLowerCase() : "cod";
  const paymentRef = typeof body?.payment_ref === "string" ? body.payment_ref.trim().slice(0, 80) : null;

  if (
    !buyerName ||
    !phone ||
    !address ||
    !product ||
    !Number.isFinite(quantity) || quantity <= 0 ||
    !Number.isFinite(totalCost) || totalCost < 0 ||
    !ALLOWED_COURIERS.has(courierType) ||
    !ALLOWED_PAYMENTS.has(paymentMethod)
  ) {
    return json({ error: "Please complete all required order fields." }, 400);
  }

  if (
    buyerName.length > 80 ||
    phone.length > 20 ||
    address.length > 300 ||
    product.length > 80 ||
    (landmark?.length ?? 0) > 160 ||
    (courierOther?.length ?? 0) > 80 ||
    quantity > 1e5 ||
    totalCost > 1e8
  ) {
    return json({ error: "One of your entries is too long or too large." }, 400);
  }

  if (courierType === "Other" && !courierOther) {
    return json({ error: "Please specify your preferred courier." }, 400);
  }

  const authBuyer = await requireActiveMember(env, phone, "buyer");
  if (!authBuyer.ok) {
    return json({ error: authBuyer.error }, 403);
  }

  await env.DB.prepare(
    `INSERT INTO orders
      (buyer_name, phone, address, landmark, product, quantity, unit_price, total_cost, courier_type, courier_other, payment_method, payment_ref, payment_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid')`
  )
    .bind(
      buyerName,
      phone,
      address,
      landmark || null,
      product,
      quantity,
      Number.isFinite(unitPrice) && unitPrice >= 0 ? unitPrice : 0,
      totalCost,
      courierType,
      courierType === "Other" ? courierOther : null,
      paymentMethod,
      paymentRef || null
    )
    .run();

  return json({ ok: true }, 201);
}

async function handleMembers(request, env) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const { data: body, error } = await readJson(request);
  if (error) return error;

  const role = typeof body?.role === "string" ? body.role.trim().toLowerCase() : "";
  const fullName = typeof body?.full_name === "string" ? body.full_name.trim().slice(0, 80) : "";
  const phone = typeof body?.phone === "string" ? body.phone.trim().slice(0, 20) : "";
  const address = typeof body?.address === "string" ? body.address.trim().slice(0, 160) : "";
  // Registration is free. These fill the existing database columns.
  const paymentMethod = "gcash";
  const paymentRef = "FREE";

  if (
    (role !== "farmer" && role !== "buyer") ||
    fullName.length < 2 ||
    !/^[0-9+() \-]{7,20}$/.test(phone) ||
    address.length < 5
  ) {
    return json(
      { error: "Please complete all registration fields." },
      400
    );
  }

  const existing = await env.DB.prepare(
    `SELECT status, role FROM members WHERE ${PHONE_SQL} = ?`
  ).bind(normalizePhone(phone)).first();

  if (!existing) {
    const pending = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM members WHERE status = 'pending'"
    ).first();
    if ((pending?.n ?? 0) >= 200) {
      return json(
        { error: "Too many registrations waiting for review. Try again later." },
        429
      );
    }
  }

  if (existing) {
    return json(
      {
        error: existing.status === "active"
          ? "This phone number is already an active registered member."
          : "This phone number is already registered and waiting for approval.",
      },
      409
    );
  }

  await env.DB.prepare(
    `INSERT INTO members
      (role, full_name, phone, address, payment_method, payment_ref, fee_paid, status)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'pending')`
  )
    .bind(role, fullName, phone, address, paymentMethod, paymentRef)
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

  if (body?.order_action !== undefined) {
    const spec = ORDER_ACTIONS.get(body.order_action);
    if (!spec) {
      return json({ error: "Invalid order action" }, 400);
    }

    const orderId = Number(body.order_id);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return json({ error: "Invalid order id" }, 400);
    }

    await env.DB.prepare(spec.sql).bind(orderId).run();
  }

  if (body?.member_action !== undefined) {
    const spec = MEMBER_ACTIONS.get(body.member_action);
    if (!spec) {
      return json({ error: "Invalid member action" }, 400);
    }

    const memberId = Number(body.member_id);
    if (!Number.isInteger(memberId) || memberId <= 0) {
      return json({ error: "Invalid member id" }, 400);
    }

    await env.DB.prepare(spec.sql).bind(memberId).run();
  }

  const { results: listings } = await env.DB.prepare(
    "SELECT * FROM listings ORDER BY approved ASC, id DESC LIMIT 500"
  ).all();

  let orders = [];
  try {
    const res = await env.DB.prepare(
      "SELECT * FROM orders ORDER BY id DESC LIMIT 500"
    ).all();
    orders = res.results || [];
  } catch {
    orders = [];
  }

  let members = [];
  try {
    const mRes = await env.DB.prepare(
      "SELECT * FROM members ORDER BY status ASC, id DESC LIMIT 500"
    ).all();
    members = mRes.results || [];
  } catch {
    members = [];
  }

  return json({ listings, orders, members });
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
      if (pathname === "/api/orders") {
        return await handleOrders(request, env);
      }
      if (pathname === "/api/members") {
        return await handleMembers(request, env);
      }
      if (pathname === "/api/admin") {
        return await handleAdmin(request, env);
      }
      if (pathname.startsWith("/api/")) {
        return json({ error: "Not found" }, 404);
      }
      // Google Search Console ownership file
      if (pathname === "/google0cf0da0571a5948b.html") {
        return new Response("google-site-verification: google0cf0da0571a5948b.html", {
          headers: { "Content-Type": "text/html; charset=utf-8" }
        });
      }
      return await env.ASSETS.fetch(request);
    } catch (err) {
      console.error("Worker error:", err);
      return json({ error: "Internal server error" }, 500);
    }
  },
};
