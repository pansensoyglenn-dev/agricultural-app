import hmac
import os
import re
import sqlite3
from pathlib import Path
from flask import Flask, jsonify, render_template, request, make_response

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
        conn.commit()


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

    action = body.get("action")
    with get_db() as conn:
        if action is not None:
            sql = ADMIN_ACTIONS.get(action)
            if not sql:
                return json_no_store({"error": "Invalid action"}, 400)

            listing_id = body.get("id")
            if not isinstance(listing_id, int) or isinstance(listing_id, bool) or listing_id <= 0:
                try:
                    listing_id = int(listing_id)
                except (TypeError, ValueError):
                    return json_no_store({"error": "Invalid listing id"}, 400)
                if listing_id <= 0:
                    return json_no_store({"error": "Invalid listing id"}, 400)

            conn.execute(sql, (listing_id,))
            conn.commit()

        rows = conn.execute(
            "SELECT * FROM listings ORDER BY approved ASC, id DESC LIMIT 500"
        ).fetchall()

    return json_no_store([dict(r) for r in rows])


init_db()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=True)
