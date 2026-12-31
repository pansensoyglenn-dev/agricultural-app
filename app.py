import hmac
import os
import re
import sqlite3
from pathlib import Path
from flask import Flask, jsonify, render_template, request, make_response, send_from_directory

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = Path(os.environ.get("ANI_DB_PATH", BASE_DIR / "ani_market.db"))
ADMIN_KEY = os.environ.get("ADMIN_KEY", "").strip()

app = Flask(__name__)

FIELDS = {
    "product": (2, 80),
    "price": (1, 40),
    "quantity": (1, 40),
    "farmer": (2, 80),
    "address": (5, 160),
    "phone": (7, 20),
    "email": (0, 120),
    "details": (0, 300),
}

INSERT_COLS = [
    "product",
    "price",
    "quantity",
    "farmer",
    "address",
    "phone",
    "email",
    "details",
]

PUBLIC_COLS = f"id, {', '.join(INSERT_COLS)}, created_at"

ADMIN_ACTIONS = {
    "approve": "UPDATE listings SET approved = 1 WHERE id = ?",
    "hide": "UPDATE listings SET approved = 0 WHERE id = ?",
    "delete": "DELETE FROM listings WHERE id = ?",
}


ORDER_ACTIONS = {
    "confirm": "UPDATE orders SET status = 'confirmed' WHERE id = ?",
    "complete": "UPDATE orders SET status = 'completed' WHERE id = ?",
    "mark_paid": "UPDATE orders SET payment_status = 'paid' WHERE id = ?",
    "delete": "DELETE FROM orders WHERE id = ?",
}

MEMBER_ACTIONS = {
    "activate": "UPDATE members SET status = 'active' WHERE id = ?",
    "suspend": "UPDATE members SET status = 'pending' WHERE id = ?",
    "delete": "DELETE FROM members WHERE id = ?",
}

ALLOWED_COURIERS = {"J&T Express", "Lalamove", "Other", "I will pick them up"}
ALLOWED_PAYMENTS = {"cod", "gcash", "paypal"}


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with get_db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS listings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product TEXT NOT NULL,
                price TEXT NOT NULL,
                quantity TEXT NOT NULL,
                farmer TEXT NOT NULL,
                address TEXT NOT NULL,
                phone TEXT NOT NULL,
                email TEXT,
                details TEXT,
                approved INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS members (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                role TEXT NOT NULL,
                full_name TEXT NOT NULL,
                phone TEXT NOT NULL UNIQUE,
                address TEXT NOT NULL,
                payment_method TEXT NOT NULL,
                payment_ref TEXT NOT NULL,
                fee_paid REAL NOT NULL DEFAULT 1000,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                buyer_name TEXT NOT NULL,
                phone TEXT NOT NULL,
                address TEXT NOT NULL,
                landmark TEXT,
                product TEXT NOT NULL,
                quantity REAL NOT NULL,
                unit_price REAL NOT NULL DEFAULT 0,
                total_cost REAL NOT NULL,
                courier_type TEXT NOT NULL,
                courier_other TEXT,
                payment_method TEXT NOT NULL,
                payment_ref TEXT,
                payment_status TEXT NOT NULL DEFAULT 'unpaid',
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )
        conn.commit()


def member_error(conn, phone, role):
    """Return an error message, or None if the phone is an active member."""
    row = conn.execute(
        "SELECT role, status FROM members WHERE phone = ?", (phone,)
    ).fetchone()
    if not row:
        return (f"Only registered {role}s can continue. "
                "Complete the one-time \u20b11,000 lifetime registration first.")
    if row["role"] != role:
        return f"This phone number is registered as a {row['role']}, not a {role}."
    if row["status"] != "active":
        return f"Your {role} registration is still pending payment verification."
    return None


def text(body, key):
    val = body.get(key)
    return val.strip() if isinstance(val, str) else ""


def json_no_store(data, status=200):
    resp = make_response(jsonify(data), status)
    resp.headers["Cache-Control"] = "no-store"
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
    return resp


def clean_body(body):
    if not isinstance(body, dict):
        return None

    website = body.get("website")
    if isinstance(website, str) and website.strip():
        return {"honeypot": True}

    out = {}
    for key, (min_len, max_len) in FIELDS.items():
        val = body.get(key)
        raw = val.strip() if isinstance(val, str) else ""
        if len(raw) < min_len or len(raw) > max_len:
            return None
        out[key] = raw or None

    if not out["phone"] or not re.match(r"^[0-9+() \-]+$", out["phone"]):
        return None

    if out["email"] and not re.match(r"^[^\s@&?]+@[^\s@&?]+\.[^\s@&?]+$", out["email"]):
        return None

    if body.get("consent") is not True:
        return None

    return out


def extract_admin_key(body):
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        return auth[7:].strip()
    key = body.get("key") if isinstance(body, dict) else ""
    return key.strip() if isinstance(key, str) else ""


def same_secret(provided, saved):
    if not provided or not saved:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), saved.encode("utf-8"))


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/admin")
def admin_page():
    return render_template("admin.html")


@app.route("/api/listings", methods=["GET", "POST", "OPTIONS"])
def api_listings():
    if request.method == "OPTIONS":
        return ("", 204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Max-Age": "86400",
        })

    if request.method == "GET":
        with get_db() as conn:
            rows = conn.execute(
                f"SELECT {PUBLIC_COLS} FROM listings WHERE approved = 1 ORDER BY id DESC LIMIT 500"
            ).fetchall()
        return json_no_store([dict(r) for r in rows])

    body = request.get_json(silent=True)
    if body is None:
        return json_no_store({"error": "Invalid JSON"}, 400)

    cleaned = clean_body(body)
    if cleaned and cleaned.get("honeypot"):
        return json_no_store({"ok": True}, 201)
    if not cleaned:
        return json_no_store({"error": "Please check your entries"}, 400)

    with get_db() as conn:
        problem = member_error(conn, cleaned["phone"], "farmer")
        if problem:
            return json_no_store({"error": problem}, 403)

        waiting = conn.execute(
            "SELECT COUNT(*) AS n FROM listings WHERE approved = 0"
        ).fetchone()
        if (waiting["n"] if waiting else 0) >= 200:
            return json_no_store(
                {"error": "Too many listings waiting for review. Try again later."},
                429,
            )

        placeholders = ", ".join("?" for _ in INSERT_COLS)
        cols_sql = ", ".join(INSERT_COLS)
        conn.execute(
            f"INSERT INTO listings ({cols_sql}, approved) VALUES ({placeholders}, 0)",
            [cleaned[col] for col in INSERT_COLS],
        )
        conn.commit()

    return json_no_store({"ok": True}, 201)


@app.route("/api/members", methods=["POST"])
def api_members():
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return json_no_store({"error": "Invalid JSON"}, 400)

    role = text(body, "role").lower()
    name = text(body, "full_name")[:80]
    phone = text(body, "phone")[:20]
    address = text(body, "address")[:160]
    method = text(body, "payment_method").lower()
    ref = text(body, "payment_ref")[:80]

    if (role not in ("farmer", "buyer") or len(name) < 2
            or not re.match(r"^[0-9+() \-]{7,20}$", phone) or len(address) < 5
            or method not in ("gcash", "paypal") or len(ref) < 4):
        return json_no_store(
            {"error": "Please complete all registration fields and your payment reference number."}, 400)

    try:
        with get_db() as conn:
            conn.execute(
                "INSERT INTO members (role, full_name, phone, address, payment_method, payment_ref) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (role, name, phone, address, method, ref),
            )
    except sqlite3.IntegrityError:
        return json_no_store({"error": "This phone number is already registered."}, 409)

    return json_no_store({"ok": True}, 201)


@app.route("/api/orders", methods=["POST"])
def api_orders():
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return json_no_store({"error": "Invalid JSON"}, 400)

    name, phone = text(body, "buyer_name"), text(body, "phone")
    address, product = text(body, "address"), text(body, "product")
    courier = text(body, "courier_type")
    courier_other = text(body, "courier_other")
    method = text(body, "payment_method").lower() or "cod"
    try:
        quantity = float(body.get("quantity"))
        unit_price = float(body.get("unit_price") or 0)
        total = float(body.get("total_cost"))
    except (TypeError, ValueError):
        quantity = unit_price = total = -1.0

    if (not (name and phone and address and product)
            or not 0 < quantity < float("inf") or not 0 <= total < float("inf")
            or courier not in ALLOWED_COURIERS or method not in ALLOWED_PAYMENTS):
        return json_no_store({"error": "Please complete all required order fields."}, 400)
    if courier == "Other" and not courier_other:
        return json_no_store({"error": "Please specify your preferred courier."}, 400)

    with get_db() as conn:
        problem = member_error(conn, phone, "buyer")
        if problem:
            return json_no_store({"error": problem}, 403)
        conn.execute(
            "INSERT INTO orders (buyer_name, phone, address, landmark, product, quantity, "
            "unit_price, total_cost, courier_type, courier_other, payment_method, payment_ref) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (name, phone, address, text(body, "landmark") or None, product, quantity,
             max(unit_price, 0), total, courier,
             courier_other if courier == "Other" else None, method,
             text(body, "payment_ref")[:80] or None),
        )

    return json_no_store({"ok": True}, 201)


@app.route("/api/admin", methods=["POST", "OPTIONS"])
def api_admin():
    if request.method == "OPTIONS":
        return ("", 204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Max-Age": "86400",
        })

    if not ADMIN_KEY:
        return json_no_store(
            {"error": "Admin password is not set. Set ADMIN_KEY environment variable."},
            503,
        )

    body = request.get_json(silent=True)
    if body is None:
        return json_no_store({"error": "Invalid JSON"}, 400)

    provided = extract_admin_key(body)
    if not same_secret(provided, ADMIN_KEY):
        return json_no_store({"error": "Wrong password"}, 401)

    with get_db() as conn:
        for action_key, id_key, actions in (
            ("action", "id", ADMIN_ACTIONS),
            ("order_action", "order_id", ORDER_ACTIONS),
            ("member_action", "member_id", MEMBER_ACTIONS),
        ):
            action = body.get(action_key)
            if action is None:
                continue
            sql = actions.get(action) if isinstance(action, str) else None
            if not sql:
                return json_no_store({"error": "Invalid action"}, 400)
            try:
                row_id = int(body.get(id_key))
            except (TypeError, ValueError):
                row_id = 0
            if row_id <= 0:
                return json_no_store({"error": "Invalid id"}, 400)
            conn.execute(sql, (row_id,))

        def rows(query):
            return [dict(r) for r in conn.execute(query).fetchall()]

        data = {
            "listings": rows("SELECT * FROM listings ORDER BY approved ASC, id DESC LIMIT 500"),
            "orders": rows("SELECT * FROM orders ORDER BY id DESC LIMIT 500"),
            "members": rows("SELECT * FROM members ORDER BY status ASC, id DESC LIMIT 500"),
        }

    return json_no_store(data)


@app.route("/manifest.json")
@app.route("/sw.js")
@app.route("/icon-192.png")
@app.route("/icon-512.png")
def app_files():
    return send_from_directory(BASE_DIR / "static", request.path.lstrip("/"))


@app.route("/privacy.html")
def privacy():
    return send_from_directory(BASE_DIR, "privacy.html")


init_db()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=True)
