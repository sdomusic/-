import http.server
import json
import os
import sqlite3
import threading
import webbrowser
from urllib.parse import urlparse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("DB_PATH", os.path.join(BASE_DIR, "data", "workbench.db"))
HTML_PATH = os.path.join(BASE_DIR, "index.html")
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8765"))

MONTHS = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"]

DEFAULT_2026 = {
    "accounts": ["是彬彬呀", "彬哥有财", "闫如玉"],
    "months": {
        "1月": {"rebate": 870, "rows": [{"account": "是彬彬呀", "gross": 10300, "spend": 5851}, {"account": "彬哥有财", "gross": 7614, "spend": 2641}]},
        "2月": {"rebate": 2353, "rows": [{"account": "是彬彬呀", "gross": 15885, "spend": 8166}, {"account": "彬哥有财", "gross": 13131, "spend": 4598}]},
        "3月": {"rebate": 2372, "rows": [{"account": "是彬彬呀", "gross": 16506, "spend": 7848}, {"account": "彬哥有财", "gross": 14946, "spend": 5008}]},
        "4月": {"rebate": 2380, "rows": [{"account": "是彬彬呀", "gross": 13595, "spend": 8153}, {"account": "彬哥有财", "gross": 13730, "spend": 5773}]},
        "5月": {"rebate": 3392, "rows": [{"account": "是彬彬呀", "gross": 16400, "spend": 8357}, {"account": "彬哥有财", "gross": 30300, "spend": 10089}]},
        "6月": {"rebate": 2014, "rows": [{"account": "是彬彬呀", "gross": 10270, "spend": 5011}, {"account": "彬哥有财", "gross": 18508, "spend": 4747}]},
        "7月": {"rebate": 3541, "rows": [{"account": "是彬彬呀", "gross": 16141, "spend": 8508}, {"account": "彬哥有财", "gross": 26528, "spend": 13973}]},
        "8月": {"rebate": 9459, "rows": [{"account": "是彬彬呀", "gross": 28261, "spend": 20845}, {"account": "彬哥有财", "gross": 28390, "spend": 22562}]},
        "9月": {"rebate": 11785, "rows": [{"account": "是彬彬呀", "gross": 25742, "spend": 20961}, {"account": "彬哥有财", "gross": 32310, "spend": 24157}, {"account": "闫如玉", "gross": 6594, "spend": 6533}]},
        "10月": {"rebate": 14849, "rows": [{"account": "是彬彬呀", "gross": 17388, "spend": 11722}, {"account": "彬哥有财", "gross": 25357, "spend": 18102}, {"account": "闫如玉", "gross": 37695, "spend": 32103}]},
        "11月": {"rebate": 14315, "rows": [{"account": "是彬彬呀", "gross": 12997, "spend": 12198}, {"account": "彬哥有财", "gross": 14200, "spend": 13730}, {"account": "闫如玉", "gross": 39429, "spend": 36447}]},
        "12月": {"rebate": None, "rows": [{"account": "是彬彬呀", "gross": None, "spend": None}, {"account": "彬哥有财", "gross": None, "spend": None}, {"account": "闫如玉", "gross": None, "spend": None}]},
    },
}


def init_db():
    os.makedirs(os.path.dirname(os.path.abspath(DB_PATH)), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    cur.execute("""
        CREATE TABLE IF NOT EXISTS app_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS year_accounts (
            year TEXT NOT NULL,
            account_name TEXT NOT NULL,
            sort_order INTEGER NOT NULL,
            PRIMARY KEY (year, account_name)
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS monthly_rebates (
            year TEXT NOT NULL,
            month TEXT NOT NULL,
            rebate REAL,
            PRIMARY KEY (year, month)
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS monthly_records (
            year TEXT NOT NULL,
            month TEXT NOT NULL,
            account_name TEXT NOT NULL,
            gross REAL,
            spend REAL,
            PRIMARY KEY (year, month, account_name)
        )
    """)
    cur.execute("SELECT COUNT(*) FROM year_accounts")
    if cur.fetchone()[0] == 0:
        write_state_to_db(conn, {"activeYear": "2026", "years": {"2026": DEFAULT_2026}})
    conn.commit()
    conn.close()


def write_state_to_db(conn, state):
    cur = conn.cursor()
    cur.execute("DELETE FROM year_accounts")
    cur.execute("DELETE FROM monthly_rebates")
    cur.execute("DELETE FROM monthly_records")
    cur.execute("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)", ("activeYear", state["activeYear"]))

    for year, ydata in state["years"].items():
        for idx, acct in enumerate(ydata.get("accounts", [])):
            cur.execute(
                "INSERT INTO year_accounts (year, account_name, sort_order) VALUES (?, ?, ?)",
                (year, acct, idx),
            )
        for month, mdata in ydata.get("months", {}).items():
            cur.execute(
                "INSERT INTO monthly_rebates (year, month, rebate) VALUES (?, ?, ?)",
                (year, month, mdata.get("rebate")),
            )
            for row in mdata.get("rows", []):
                cur.execute(
                    "INSERT INTO monthly_records (year, month, account_name, gross, spend) VALUES (?, ?, ?, ?, ?)",
                    (year, month, row["account"], row.get("gross"), row.get("spend")),
                )


def read_state_from_db():
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    cur.execute("SELECT value FROM app_meta WHERE key = 'activeYear'")
    row = cur.fetchone()
    active_year = row[0] if row else "2026"

    cur.execute("SELECT year, account_name FROM year_accounts ORDER BY year, sort_order")
    years = {}
    for year, acct in cur.fetchall():
        if year not in years:
            years[year] = {"accounts": [], "months": {m: {"rebate": None, "rows": []} for m in MONTHS}}
        years[year]["accounts"].append(acct)

    cur.execute("SELECT year, month, rebate FROM monthly_rebates")
    for year, month, rebate in cur.fetchall():
        if year in years and month in years[year]["months"]:
            years[year]["months"][month]["rebate"] = rebate

    cur.execute("SELECT year, month, account_name, gross, spend FROM monthly_records")
    for year, month, acct, gross, spend in cur.fetchall():
        if year in years and month in years[year]["months"]:
            years[year]["months"][month]["rows"].append({"account": acct, "gross": gross, "spend": spend})

    conn.close()
    if active_year not in years and years:
        active_year = sorted(years.keys())[0]
    return {"activeYear": active_year, "years": years}


class WorkbenchHandler(http.server.BaseHTTPRequestHandler):
    def _send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path in ("/", "/index.html"):
            with open(HTML_PATH, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif parsed.path == "/api/state":
            self._send_json(200, read_state_from_db())
        else:
            self.send_error(404, "Not Found")

    def do_POST(self):
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        if parsed.path == "/api/state":
            try:
                state = json.loads(raw.decode("utf-8"))
                conn = sqlite3.connect(DB_PATH)
                write_state_to_db(conn, state)
                conn.commit()
                conn.close()
                self._send_json(200, {"ok": True})
            except Exception as e:
                self._send_json(400, {"ok": False, "error": str(e)})
        elif parsed.path == "/api/reset":
            conn = sqlite3.connect(DB_PATH)
            default_state = {"activeYear": "2026", "years": {"2026": DEFAULT_2026}}
            write_state_to_db(conn, default_state)
            conn.commit()
            conn.close()
            self._send_json(200, default_state)
        else:
            self.send_error(404, "Not Found")

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    init_db()
    server = http.server.ThreadingHTTPServer((HOST, PORT), WorkbenchHandler)
    print(f"账号收支统计工作台已启动: http://{HOST}:{PORT}", flush=True)
    print(f"SQLite 数据库文件位置: {DB_PATH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
