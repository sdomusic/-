import base64
import datetime
import http.server
import io
import json
import os
import shutil
import sqlite3
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from urllib.parse import urlparse
try:
    from zoneinfo import ZoneInfo
except ImportError:
    ZoneInfo = None

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("DB_PATH", os.path.join(BASE_DIR, "data", "workbench.db"))
HTML_PATH = os.path.join(BASE_DIR, "index.html")
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8765"))
APP_PASSWORD = os.environ.get("APP_PASSWORD", "").strip()


def is_authorized(handler):
    if not APP_PASSWORD:
        return True
    auth_header = handler.headers.get("Authorization", "")
    if not auth_header.startswith("Basic "):
        return False
    try:
        decoded = base64.b64decode(auth_header[6:]).decode("utf-8", errors="ignore")
        _, pwd = decoded.split(":", 1) if ":" in decoded else ("", decoded)
        return pwd == APP_PASSWORD
    except Exception:
        return False

FAVICON_SVG = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#4f46e5"/><path d="M16 46h32M22 40V30M32 40V18M42 40V24" stroke="#ffffff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>'

MONTHS = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"]

DEFAULT_2026 = {
    "accounts": ["示例账号"],
    "months": {m: {"rebate": None, "rows": [{"account": "示例账号", "gross": None, "spend": None}]} for m in MONTHS},
}

def get_meta(key, default=""):
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    cur.execute("SELECT value FROM app_meta WHERE key = ?", (key,))
    row = cur.fetchone()
    conn.close()
    return row[0] if row else default


def set_meta(key, value):
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    cur.execute("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)", (key, str(value)))
    conn.commit()
    conn.close()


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
    # Truly empty initial state; user imports Excel or creates years manually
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
    active_year = row[0] if row else ""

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
    if active_year not in years:
        active_year = sorted(years.keys())[0] if years else ""
    return {"activeYear": active_year, "years": years}


def create_backup_zip_bytes():
    """Creates an online-consistent zip containing workbench.db and state_snapshot.json."""
    with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
        tmp_db_path = tmp.name
    try:
        src_conn = sqlite3.connect(DB_PATH)
        dst_conn = sqlite3.connect(tmp_db_path)
        src_conn.backup(dst_conn)
        dst_conn.close()
        src_conn.close()

        state_json = json.dumps(read_state_from_db(), ensure_ascii=False, indent=2).encode("utf-8")
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.write(tmp_db_path, arcname="workbench.db")
            zf.writestr("state_snapshot.json", state_json)
        return buf.getvalue()
    finally:
        if os.path.exists(tmp_db_path):
            os.remove(tmp_db_path)


def restore_from_bytes(raw_bytes):
    """Restores workbench.db from an uploaded .zip (with workbench.db or state_snapshot.json) or raw .db file."""
    with tempfile.NamedTemporaryFile(suffix=".tmp", delete=False) as tmp:
        tmp_path = tmp.name
    try:
        if raw_bytes[:4] == b"PK\x03\x04":
            with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zf:
                names = zf.namelist()
                if "workbench.db" in names:
                    with open(tmp_path, "wb") as f:
                        f.write(zf.read("workbench.db"))
                elif "state_snapshot.json" in names:
                    state = json.loads(zf.read("state_snapshot.json").decode("utf-8"))
                    conn = sqlite3.connect(DB_PATH)
                    write_state_to_db(conn, state)
                    conn.commit()
                    conn.close()
                    return read_state_from_db()
                else:
                    raise ValueError("压缩包内未找到 workbench.db 或 state_snapshot.json")
        else:
            with open(tmp_path, "wb") as f:
                f.write(raw_bytes)

        # Validate SQLite integrity & required tables
        test_conn = sqlite3.connect(tmp_path)
        cur = test_conn.cursor()
        cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
        tables = {r[0] for r in cur.fetchall()}
        test_conn.close()
        if not {"year_accounts", "monthly_records"}.issubset(tables):
            raise ValueError("无效的工作台数据库文件")

        shutil.copyfile(tmp_path, DB_PATH)
        return read_state_from_db()
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


def get_now():
    tz_name = os.environ.get("TZ", "Asia/Shanghai").strip() or "Asia/Shanghai"
    if ZoneInfo is not None:
        try:
            return datetime.datetime.now(ZoneInfo(tz_name))
        except Exception:
            pass
    return datetime.datetime.now()


def normalize_backup_time(raw):
    text = (raw or "03:00").strip()
    if ":" not in text:
        return "03:00"
    parts = text.split(":", 1)
    try:
        hh = max(0, min(23, int(parts[0])))
        mm = max(0, min(59, int(parts[1])))
        return f"{hh:02d}:{mm:02d}"
    except ValueError:
        return "03:00"


def get_tg_config():
    return {
        "botToken": get_meta("tg_bot_token", os.environ.get("TG_BOT_TOKEN", "")),
        "chatId": get_meta("tg_chat_id", os.environ.get("TG_CHAT_ID", "")),
        "backupTime": normalize_backup_time(get_meta("tg_backup_time", os.environ.get("BACKUP_TIME", "03:00"))),
        "enabled": get_meta("tg_enabled", "1" if os.environ.get("TG_BOT_TOKEN") else "0") == "1",
        "lastBackupDate": get_meta("tg_last_backup_date", ""),
        "lastBackupStatus": get_meta("tg_last_backup_status", "尚未执行"),
        "backupPending": get_meta("tg_backup_pending", "0") == "1",
    }


def mark_data_dirty():
    # 数据有新增/修改/恢复后打待备份标记，次日凌晨才发；版本号防发送期间的新改动被误清
    try:
        version = int(get_meta("tg_data_version", "0") or "0")
    except ValueError:
        version = 0
    set_meta("tg_data_version", str(version + 1))
    set_meta("tg_backup_pending", "1")


def clear_backup_pending_if_unchanged(version):
    if get_meta("tg_data_version", "0") == str(version):
        set_meta("tg_backup_pending", "0")


def send_backup_to_telegram(bot_token, chat_id, caption_prefix="夜间自动备份"):
    if not bot_token or not chat_id:
        raise ValueError("请先配置 Telegram Bot Token 和 Chat ID")

    zip_bytes = create_backup_zip_bytes()
    now_dt = get_now()
    now_str = now_dt.strftime("%Y-%m-%d %H:%M")
    filename = f"workbench_backup_{now_dt.strftime('%Y%m%d_%H%M%S')}.zip"
    caption = f"📦 账号收支工作台{caption_prefix}\n🕒 时间: {now_str}\n💾 包含完整 SQLite 数据库 (workbench.db) 与 JSON 快照"

    boundary = "----WebKitFormBoundary" + uuid.uuid4().hex
    parts = []

    def add_field(name, value):
        parts.append(f"--{boundary}\r\n".encode("utf-8"))
        parts.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        parts.append(f"{value}\r\n".encode("utf-8"))

    add_field("chat_id", chat_id)
    add_field("caption", caption)

    parts.append(f"--{boundary}\r\n".encode("utf-8"))
    parts.append(f'Content-Disposition: form-data; name="document"; filename="{filename}"\r\n'.encode("utf-8"))
    parts.append(b"Content-Type: application/zip\r\n\r\n")
    parts.append(zip_bytes)
    parts.append(b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))

    body = b"".join(parts)
    url = f"https://api.telegram.org/bot{bot_token}/sendDocument"
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "Content-Length": str(len(body))},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            res_data = json.loads(resp.read().decode("utf-8"))
            if not res_data.get("ok"):
                raise RuntimeError(res_data.get("description", "Telegram API 返回失败"))
            set_meta("tg_last_backup_status", f"成功 ({now_str})")
            return res_data
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="ignore")
        set_meta("tg_last_backup_status", f"失败: {err_body[:80]}")
        raise RuntimeError(f"Telegram 请求失败 ({e.code}): {err_body}")
    except Exception as e:
        set_meta("tg_last_backup_status", f"失败: {str(e)[:80]}")
        raise


def backup_scheduler_loop():
    init_now = get_now()
    init_cfg = get_tg_config()
    print(
        f"[Backup Scheduler] 已启动 | 当前时间: {init_now.strftime('%Y-%m-%d %H:%M:%S %Z')} | "
        f"启用: {init_cfg['enabled']} | 计划时间: {init_cfg['backupTime']} | 上次成功日期: {init_cfg['lastBackupDate'] or '无'}",
        flush=True,
    )
    last_attempt_ts = 0.0
    while True:
        try:
            cfg = get_tg_config()
            if cfg["enabled"] and cfg["botToken"] and cfg["chatId"]:
                now = get_now()
                today_str = now.strftime("%Y-%m-%d")
                hhmm = now.strftime("%H:%M")
                # Trigger within a 5-minute window starting at backupTime so restarts/slow ticks won't miss it
                sched_h, sched_m = map(int, cfg["backupTime"].split(":"))
                now_mins = now.hour * 60 + now.minute
                sched_mins = sched_h * 60 + sched_m
                in_window = 0 <= (now_mins - sched_mins) < 5
                if in_window and cfg["backupPending"] and cfg["lastBackupDate"] != today_str and (time.time() - last_attempt_ts) >= 60:
                    last_attempt_ts = time.time()
                    version = get_meta("tg_data_version", "0")
                    print(f"[Backup Scheduler] 到达计划时间 ({hhmm}) 且有数据变更，开始执行夜间自动备份...", flush=True)
                    try:
                        send_backup_to_telegram(cfg["botToken"], cfg["chatId"], "夜间自动备份")
                        set_meta("tg_last_backup_date", today_str)
                        clear_backup_pending_if_unchanged(version)
                        print(f"[Backup Scheduler] 夜间自动备份成功 ({today_str} {hhmm})", flush=True)
                    except Exception as e:
                        print(f"[Backup Scheduler] 发送 Telegram 失败，将于窗口内重试: {e}", flush=True)
        except Exception as e:
            print(f"[Backup Scheduler] 异常: {e}", flush=True)
        time.sleep(20)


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
        if parsed.path == "/healthz":
            self._send_json(200, {"ok": True})
            return
        if not is_authorized(self):
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="account-workbench"')
            self.end_headers()
            self.wfile.write("需要访问密码".encode("utf-8"))
            return
        if parsed.path in ("/favicon.ico", "/favicon.svg"):
            self.send_response(200)
            self.send_header("Content-Type", "image/svg+xml")
            self.send_header("Content-Length", str(len(FAVICON_SVG)))
            self.end_headers()
            self.wfile.write(FAVICON_SVG)
            return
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
        elif parsed.path == "/api/backup":
            zip_bytes = create_backup_zip_bytes()
            fname = f"account_workbench_backup_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}.zip"
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
            self.send_header("Content-Length", str(len(zip_bytes)))
            self.end_headers()
            self.wfile.write(zip_bytes)
        elif parsed.path == "/api/tg-config":
            cfg = get_tg_config()
            self._send_json(200, cfg)
        else:
            self.send_error(404, "Not Found")

    def do_POST(self):
        if not is_authorized(self):
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return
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
                mark_data_dirty()
                self._send_json(200, {"ok": True})
            except Exception as e:
                self._send_json(400, {"ok": False, "error": str(e)})
        elif parsed.path == "/api/restore":
            try:
                restored_state = restore_from_bytes(raw)
                mark_data_dirty()
                self._send_json(200, {"ok": True, "state": restored_state})
            except Exception as e:
                self._send_json(400, {"ok": False, "error": str(e)})
        elif parsed.path == "/api/tg-config":
            try:
                cfg = json.loads(raw.decode("utf-8"))
                prev_time = normalize_backup_time(get_meta("tg_backup_time", "03:00"))
                new_time = normalize_backup_time(cfg.get("backupTime", "03:00"))
                prev_enabled = get_meta("tg_enabled", "0") == "1"
                new_enabled = bool(cfg.get("enabled"))
                set_meta("tg_bot_token", cfg.get("botToken", "").strip())
                set_meta("tg_chat_id", cfg.get("chatId", "").strip())
                set_meta("tg_backup_time", new_time)
                set_meta("tg_enabled", "1" if new_enabled else "0")
                # Reset daily lock when schedule time changes or timer is re-enabled
                if new_time != prev_time or (new_enabled and not prev_enabled):
                    set_meta("tg_last_backup_date", "")
                print(
                    f"[Backup Scheduler] 配置已更新 | 启用: {new_enabled} | 计划时间: {new_time}",
                    flush=True,
                )
                self._send_json(200, {"ok": True, "config": get_tg_config()})
            except Exception as e:
                self._send_json(400, {"ok": False, "error": str(e)})
        elif parsed.path == "/api/backup/telegram":
            try:
                cfg = get_tg_config()
                version = get_meta("tg_data_version", "0")
                send_backup_to_telegram(cfg["botToken"], cfg["chatId"], "手动测试备份")
                clear_backup_pending_if_unchanged(version)
                self._send_json(200, {"ok": True, "config": get_tg_config()})
            except Exception as e:
                self._send_json(400, {"ok": False, "error": str(e), "config": get_tg_config()})
        else:
            self.send_error(404, "Not Found")

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    init_db()
    t = threading.Thread(target=backup_scheduler_loop, daemon=True)
    t.start()
    server = http.server.ThreadingHTTPServer((HOST, PORT), WorkbenchHandler)
    print(f"账号收支统计工作台已启动: http://{HOST}:{PORT}", flush=True)
    print(f"SQLite 数据库文件位置: {DB_PATH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
