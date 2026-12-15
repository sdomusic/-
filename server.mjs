// 账号收支统计工作台 · 独立部署版服务端
// 零第三方依赖：Node 24 内置 http + node:sqlite + fetch。
// 数据存 SQLite 文件（DATA_DIR/workbench.db），Docker 里挂 volume 持久化。
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), "data");
let APP_PASSWORD = process.env.APP_PASSWORD || "";
// .env.example 里的占位符不是真密码：忘了改就等于没设密码，启动时大声提醒
if (["change-me-to-a-strong-password", "请改成你自己的强密码"].includes(APP_PASSWORD)) {
  console.warn("⚠️ APP_PASSWORD 还是 .env.example 的占位符，已按未设密码处理！请在 .env 里改成你自己的强密码后重启。");
  APP_PASSWORD = "";
}
const SEED_FILE = process.env.SEED_FILE || "";
const TIMEZONE = process.env.TZ || "Asia/Shanghai";
const rootDir = dirname(fileURLToPath(import.meta.url));

mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(join(DATA_DIR, "workbench.db"));
db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  color TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE TABLE IF NOT EXISTS monthly_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year INTEGER NOT NULL,
  month INTEGER NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  gross_cents INTEGER NOT NULL DEFAULT 0,
  spend_cents INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  UNIQUE(year, month, account_id)
);
CREATE TABLE IF NOT EXISTS monthly_rebates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year INTEGER NOT NULL,
  month INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  UNIQUE(year, month)
);
CREATE TABLE IF NOT EXISTS backup_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reason TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE TABLE IF NOT EXISTS backup_settings (
  id INTEGER PRIMARY KEY,
  bot_token TEXT,
  chat_id TEXT,
  send_time TEXT NOT NULL DEFAULT '03:00',
  enabled INTEGER NOT NULL DEFAULT 0,
  last_status TEXT,
  last_sent_at INTEGER,
  last_sent_date TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
`);

const ACCOUNT_COLORS = [
  "#6d5df6", "#07976a", "#e07b1f", "#2e5fa3",
  "#b3402e", "#178a50", "#a34a7a", "#5b7a1e",
];
const toCents = (yuan) => Math.round(Number(yuan) * 100);
const nowMs = () => Date.now();

function checkYearMonth(year, month) {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new Error("年份不正确");
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new Error("月份在 1 到 12 之间");
}
function checkYuan(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100_000_000) throw new Error(`${label}请填不小于 0 的数字`);
  return n;
}
function checkName(name) {
  const text = String(name ?? "").trim();
  if (!text || text.length > 30) throw new Error("账号名称不能为空且最多 30 个字");
  return text;
}

function upsertRecord(year, month, accountId, grossYuan, spendYuan) {
  db.prepare(
    `INSERT INTO monthly_records (year, month, account_id, gross_cents, spend_cents, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(year, month, account_id)
     DO UPDATE SET gross_cents = excluded.gross_cents, spend_cents = excluded.spend_cents, updated_at = excluded.updated_at`,
  ).run(year, month, accountId, toCents(grossYuan), toCents(spendYuan), nowMs());
}
function upsertRebate(year, month, amountYuan) {
  db.prepare(
    `INSERT INTO monthly_rebates (year, month, amount_cents, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(year, month)
     DO UPDATE SET amount_cents = excluded.amount_cents, updated_at = excluded.updated_at`,
  ).run(year, month, toCents(amountYuan), nowMs());
}
function inTransaction(fn) {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ---------- 备份 ----------
function collectBackup() {
  const accounts = db.prepare("SELECT * FROM accounts ORDER BY sort_order, id").all();
  const records = db.prepare("SELECT * FROM monthly_records ORDER BY year, month, account_id").all();
  const rebates = db.prepare("SELECT * FROM monthly_rebates ORDER BY year, month").all();
  return {
    app: "zhang-hao-shou-zhi-gong-zuo-tai",
    version: 1,
    exportedAt: new Date().toISOString(),
    accounts: accounts.map((a) => ({
      id: a.id, name: a.name, sortOrder: a.sort_order,
      archived: a.archived !== 0, color: a.color,
    })),
    records: records.map((r) => ({
      year: r.year, month: r.month, accountId: r.account_id,
      grossCents: r.gross_cents, spendCents: r.spend_cents,
    })),
    rebates: rebates.map((r) => ({
      year: r.year, month: r.month, amountCents: r.amount_cents,
    })),
  };
}
function validateBackup(payload) {
  if (!payload || !Array.isArray(payload.accounts) || !Array.isArray(payload.records) || !Array.isArray(payload.rebates)) {
    throw new Error("备份文件格式不正确");
  }
  const ids = new Set();
  for (const a of payload.accounts) {
    checkName(a.name);
    if (!Number.isInteger(a.id) || a.id <= 0 || ids.has(a.id)) throw new Error("备份文件里账号 id 不正确");
    ids.add(a.id);
  }
  for (const r of payload.records) {
    checkYearMonth(r.year, r.month);
    if (!ids.has(r.accountId)) throw new Error("备份文件里有记录指向不存在的账号");
    if (!Number.isInteger(r.grossCents) || r.grossCents < 0) throw new Error("备份文件里毛收入不正确");
    if (!Number.isInteger(r.spendCents) || r.spendCents < 0) throw new Error("备份文件里投流费用不正确");
  }
  for (const r of payload.rebates) {
    checkYearMonth(r.year, r.month);
    if (!Number.isInteger(r.amountCents) || r.amountCents < 0) throw new Error("备份文件里返投流不正确");
  }
  return payload;
}
function applyBackup(payload) {
  validateBackup(payload);
  inTransaction(() => {
    db.exec("DELETE FROM monthly_records; DELETE FROM monthly_rebates; DELETE FROM accounts;");
    const insAccount = db.prepare(
      "INSERT INTO accounts (id, name, sort_order, archived, color) VALUES (?, ?, ?, ?, ?)",
    );
    for (const a of payload.accounts) {
      insAccount.run(a.id, a.name, a.sortOrder ?? 0, a.archived ? 1 : 0, a.color ?? null);
    }
    const insRecord = db.prepare(
      "INSERT INTO monthly_records (year, month, account_id, gross_cents, spend_cents) VALUES (?, ?, ?, ?, ?)",
    );
    for (const r of payload.records) insRecord.run(r.year, r.month, r.accountId, r.grossCents, r.spendCents);
    const insRebate = db.prepare(
      "INSERT INTO monthly_rebates (year, month, amount_cents) VALUES (?, ?, ?)",
    );
    for (const r of payload.rebates) insRebate.run(r.year, r.month, r.amountCents);
  });
}
function snapshotBefore(reason) {
  db.prepare("INSERT INTO backup_snapshots (reason, payload) VALUES (?, ?)")
    .run(reason, JSON.stringify(collectBackup()));
  db.exec(
    "DELETE FROM backup_snapshots WHERE id NOT IN (SELECT id FROM backup_snapshots ORDER BY id DESC LIMIT 10)",
  );
}

// 无压缩 ZIP（store）打包
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function buildZip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const u16 = (v) => new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
  const u32 = (v) => new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
  const concat = (parts) => {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const local = concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(entry.data.length), u32(entry.data.length),
      u16(nameBytes.length), u16(0), nameBytes, entry.data,
    ]);
    chunks.push(local);
    central.push(concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(entry.data.length), u32(entry.data.length),
      u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0),
      u32(0), u32(offset), nameBytes,
    ]));
    offset += local.length;
  }
  const centralBytes = concat(central);
  const end = concat([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(centralBytes.length), u32(offset), u16(0),
  ]);
  return concat([...chunks, centralBytes, end]);
}
function buildBackupZip() {
  const payload = collectBackup();
  const encoder = new TextEncoder();
  const accountName = new Map(payload.accounts.map((a) => [a.id, a.name]));
  const rebateByKey = new Map(payload.rebates.map((r) => [`${r.year}-${r.month}`, r.amountCents]));
  const netByKey = new Map();
  for (const r of payload.records) {
    const key = `${r.year}-${r.month}`;
    netByKey.set(key, (netByKey.get(key) ?? 0) + r.grossCents - r.spendCents);
  }
  const rows = ["年份,月份,账号,毛收入,投流费用,净收入,ROI,马登返投流,实际收入"];
  const seen = new Set();
  for (const r of payload.records) {
    const key = `${r.year}-${r.month}`;
    const first = !seen.has(key);
    seen.add(key);
    const rebate = rebateByKey.get(key) ?? 0;
    rows.push([
      r.year, `${r.month}月`, accountName.get(r.accountId) ?? "",
      r.grossCents / 100, r.spendCents / 100, (r.grossCents - r.spendCents) / 100,
      r.spendCents > 0 ? (r.grossCents / r.spendCents).toFixed(2) : "",
      first ? rebate / 100 : "",
      first ? ((netByKey.get(key) ?? 0) + rebate) / 100 : "",
    ].join(","));
  }
  const stamp = new Date().toISOString().slice(0, 10);
  const bytes = buildZip([
    { name: "backup.json", data: encoder.encode(JSON.stringify(payload, null, 2)) },
    { name: "账号收支.csv", data: encoder.encode("\uFEFF" + rows.join("\r\n")) },
    {
      name: "说明.txt",
      data: encoder.encode(
        `账号收支工作台备份包\n导出时间：${payload.exportedAt}\n\nbackup.json 是完整数据快照（全部年度、全部账号），在工作台「备份与工具」里选这个 .zip 即可一键恢复。\n账号收支.csv 是给 Excel 看的表格。\n`,
      ),
    },
  ]);
  return { filename: `账号收支备份-${stamp}.zip`, bytes };
}

// ---------- Telegram ----------
function getSettings() {
  return db.prepare("SELECT * FROM backup_settings WHERE id = 1").get() ?? null;
}
async function sendTelegramBackup() {
  const settings = getSettings();
  if (!settings?.bot_token || !settings.chat_id) {
    throw new Error("请先填写 Bot Token 和 Chat ID 并保存设置");
  }
  const { filename, bytes } = buildBackupZip();
  const form = new FormData();
  form.append("chat_id", settings.chat_id);
  form.append("caption", `账号收支工作台备份 ${new Date().toISOString().slice(0, 10)}`);
  form.append("document", new Blob([bytes], { type: "application/zip" }), filename);
  try {
    const res = await fetch(`https://api.telegram.org/bot${settings.bot_token}/sendDocument`, {
      method: "POST",
      body: form,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.ok !== true) {
      throw new Error(body?.description ?? `Telegram 返回 ${res.status}`);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : "发送失败";
    db.prepare("UPDATE backup_settings SET last_status = ?, updated_at = ? WHERE id = 1")
      .run(`失败：${message}`, nowMs());
    throw new Error(`发送到 Telegram 失败：${message}`);
  }
  db.prepare("UPDATE backup_settings SET last_status = '成功', last_sent_at = ?, updated_at = ? WHERE id = 1")
    .run(nowMs(), nowMs());
  return { filename };
}
async function runScheduledTelegramBackup() {
  const settings = getSettings();
  if (!settings || settings.enabled !== 1) return { sent: false, reason: "未启用" };
  if (!settings.bot_token || !settings.chat_id) return { sent: false, reason: "未配置 Token 或 Chat ID" };
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const part = (type) => parts.find((p) => p.type === type)?.value ?? "00";
  const today = `${part("year")}-${part("month")}-${part("day")}`;
  const nowMinutes = Number(part("hour")) * 60 + Number(part("minute"));
  const [h = 3, m = 0] = String(settings.send_time).split(":").map(Number);
  const target = h * 60 + m;
  if (settings.last_sent_date === today) return { sent: false, reason: "今天已发送" };
  if (nowMinutes < target || nowMinutes >= target + 20) return { sent: false, reason: "未到发送时间" };
  await sendTelegramBackup();
  db.prepare("UPDATE backup_settings SET last_sent_date = ?, updated_at = ? WHERE id = 1")
    .run(today, nowMs());
  return { sent: true, reason: "已发送" };
}
setInterval(() => {
  runScheduledTelegramBackup().catch((e) => console.error("Telegram 定时备份失败:", e.message));
}, 60_000);

// 可选 seed：SEED_FILE 指向一份 JSON 备份，且数据库为空时才导入。默认不内置任何账本数据。
if (SEED_FILE && existsSync(SEED_FILE)) {
  const count = db.prepare("SELECT COUNT(*) AS n FROM accounts").get().n;
  if (count === 0) {
    applyBackup(JSON.parse(readFileSync(SEED_FILE, "utf8")));
    console.log(`已从 SEED_FILE 导入初始数据: ${SEED_FILE}`);
  }
}

// ---------- 动作（与前端 RPC 协议一致：POST /actions {action, args} -> {data}） ----------
const actions = {
  getDashboard(args) {
    const yearRows = db.prepare(
      "SELECT year FROM monthly_records UNION SELECT year FROM monthly_rebates ORDER BY year",
    ).all();
    const years = yearRows.map((r) => r.year);
    const year = args.year ?? years[years.length - 1] ?? new Date().getFullYear();
    const accounts = db.prepare("SELECT * FROM accounts ORDER BY sort_order, id").all();
    const records = db.prepare(
      "SELECT * FROM monthly_records WHERE year = ? ORDER BY month, account_id",
    ).all(year);
    const rebates = db.prepare(
      "SELECT * FROM monthly_rebates WHERE year = ? ORDER BY month",
    ).all(year);
    return {
      year,
      years,
      accounts: accounts.map((a) => ({
        id: a.id, name: a.name, sortOrder: a.sort_order,
        archived: a.archived !== 0, color: a.color,
      })),
      records: records.map((r) => ({
        id: r.id, year: r.year, month: r.month, accountId: r.account_id,
        grossCents: r.gross_cents, spendCents: r.spend_cents,
      })),
      rebates: rebates.map((r) => ({
        year: r.year, month: r.month, amountCents: r.amount_cents,
      })),
    };
  },
  saveRecord(args) {
    checkYearMonth(args.year, args.month);
    checkYuan(args.grossYuan, "毛收入");
    checkYuan(args.spendYuan, "投流费用");
    checkYuan(args.rebateYuan, "马登返投流");
    const account = db.prepare("SELECT * FROM accounts WHERE id = ?").get(args.accountId);
    if (!account) throw new Error("账号不存在，请先新增账号");
    return inTransaction(() => {
      let id;
      if (args.id != null) {
        const clash = db.prepare(
          "SELECT * FROM monthly_records WHERE year = ? AND month = ? AND account_id = ?",
        ).get(args.year, args.month, args.accountId);
        if (clash && clash.id !== args.id) {
          throw new Error(`${args.year}年${args.month}月「${account.name}」已经有一条记录了，请直接编辑那一条`);
        }
        db.prepare(
          "UPDATE monthly_records SET year = ?, month = ?, account_id = ?, gross_cents = ?, spend_cents = ?, updated_at = ? WHERE id = ?",
        ).run(args.year, args.month, args.accountId, toCents(args.grossYuan), toCents(args.spendYuan), nowMs(), args.id);
        id = args.id;
      } else {
        upsertRecord(args.year, args.month, args.accountId, args.grossYuan, args.spendYuan);
        id = db.prepare(
          "SELECT id FROM monthly_records WHERE year = ? AND month = ? AND account_id = ?",
        ).get(args.year, args.month, args.accountId).id;
      }
      upsertRebate(args.year, args.month, args.rebateYuan);
      return { id };
    });
  },
  saveMonth(args) {
    checkYearMonth(args.year, args.month);
    checkYuan(args.rebateYuan, "马登返投流");
    const entries = Array.isArray(args.entries) ? args.entries : [];
    for (const entry of entries) {
      checkYuan(entry.grossYuan, "毛收入");
      checkYuan(entry.spendYuan, "投流费用");
      if (!db.prepare("SELECT id FROM accounts WHERE id = ?").get(entry.accountId)) {
        throw new Error("有账号不存在，请刷新后重试");
      }
    }
    inTransaction(() => {
      for (const entry of entries) {
        upsertRecord(args.year, args.month, entry.accountId, entry.grossYuan, entry.spendYuan);
      }
      upsertRebate(args.year, args.month, args.rebateYuan);
    });
    return { saved: entries.length };
  },
  deleteRecord(args) {
    db.prepare("DELETE FROM monthly_records WHERE id = ?").run(args.id);
    return { ok: true };
  },
  restoreRecord(args) {
    checkYearMonth(args.year, args.month);
    if (!db.prepare("SELECT id FROM accounts WHERE id = ?").get(args.accountId)) {
      throw new Error("账号不存在，无法恢复");
    }
    upsertRecord(args.year, args.month, args.accountId, checkYuan(args.grossYuan, "毛收入"), checkYuan(args.spendYuan, "投流费用"));
    return { ok: true };
  },
  addAccount(args) {
    const name = checkName(args.name);
    if (db.prepare("SELECT id FROM accounts WHERE name = ?").get(name)) {
      throw new Error(`账号「${name}」已经存在了`);
    }
    const sortOrder = (db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM accounts").get().m) + 1;
    const info = db.prepare("INSERT INTO accounts (name, sort_order) VALUES (?, ?)").run(name, sortOrder);
    const id = Number(info.lastInsertRowid);
    db.prepare("UPDATE accounts SET color = ? WHERE id = ?")
      .run(ACCOUNT_COLORS[(id - 1) % ACCOUNT_COLORS.length], id);
    return { id, name };
  },
  renameAccount(args) {
    const name = checkName(args.name);
    const clash = db.prepare("SELECT id FROM accounts WHERE name = ? AND id != ?").get(name, args.id);
    if (clash) throw new Error(`账号「${name}」已经存在了`);
    db.prepare("UPDATE accounts SET name = ? WHERE id = ?").run(name, args.id);
    return { ok: true };
  },
  deleteAccount(args) {
    if (db.prepare("SELECT id FROM monthly_records WHERE account_id = ? LIMIT 1").get(args.id)) {
      throw new Error("这个账号还有收支记录，不能删除；可以先删掉它的记录");
    }
    db.prepare("DELETE FROM accounts WHERE id = ?").run(args.id);
    return { ok: true };
  },
  setAccountArchived(args) {
    db.prepare("UPDATE accounts SET archived = ? WHERE id = ?").run(args.archived ? 1 : 0, args.id);
    return { ok: true };
  },
  moveAccount(args) {
    const all = db.prepare("SELECT * FROM accounts ORDER BY sort_order, id").all();
    const index = all.findIndex((a) => a.id === args.id);
    const swapIndex = args.direction === "up" ? index - 1 : index + 1;
    if (index < 0 || swapIndex < 0 || swapIndex >= all.length) return { ok: true };
    inTransaction(() => {
      all.forEach((a, i) => {
        const position = i === index ? swapIndex : i === swapIndex ? index : i;
        db.prepare("UPDATE accounts SET sort_order = ? WHERE id = ?").run(position, a.id);
      });
    });
    return { ok: true };
  },
  getYearlySummary() {
    const payload = collectBackup();
    const byYear = new Map();
    const ensure = (year) => {
      if (!byYear.has(year)) byYear.set(year, { months: new Set(), gross: 0, spend: 0, rebate: 0 });
      return byYear.get(year);
    };
    for (const r of payload.records) {
      const e = ensure(r.year);
      e.months.add(r.month);
      e.gross += r.grossCents;
      e.spend += r.spendCents;
    }
    for (const r of payload.rebates) ensure(r.year).rebate += r.amountCents;
    return {
      years: [...byYear.entries()].sort((a, b) => b[0] - a[0]).map(([year, e]) => ({
        year, months: e.months.size,
        grossCents: e.gross, spendCents: e.spend,
        netCents: e.gross - e.spend, rebateCents: e.rebate,
        actualCents: e.gross - e.spend + e.rebate,
      })),
    };
  },
  exportBackup() {
    return collectBackup();
  },
  restoreBackup(args) {
    validateBackup(args.backup);
    snapshotBefore("从 JSON 备份恢复前");
    applyBackup(args.backup);
    return { ok: true, accounts: args.backup.accounts.length, records: args.backup.records.length };
  },
  importYearData(args) {
    checkYearMonth(args.year, 1);
    const records = Array.isArray(args.records) ? args.records : [];
    if (records.length === 0) throw new Error("表格里没有可导入的记录");
    const keys = new Set();
    for (const r of records) {
      checkYearMonth(args.year, r.month);
      checkName(r.account);
      checkYuan(r.grossYuan, "毛收入");
      checkYuan(r.spendYuan, "投流费用");
      const key = `${r.month}-${r.account}`;
      if (keys.has(key)) throw new Error(`表格里 ${r.month}月「${r.account}」有重复行，请检查后再导入`);
      keys.add(key);
    }
    snapshotBefore(`导入 ${args.year} 年 Excel 前`);
    inTransaction(() => {
      const byName = new Map(
        db.prepare("SELECT * FROM accounts").all().map((a) => [a.name, a.id]),
      );
      let sortOrder = (db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM accounts").get().m) + 1;
      for (const name of [...new Set(records.map((r) => r.account))]) {
        if (!byName.has(name)) {
          const info = db.prepare("INSERT INTO accounts (name, sort_order) VALUES (?, ?)").run(name, sortOrder++);
          const id = Number(info.lastInsertRowid);
          db.prepare("UPDATE accounts SET color = ? WHERE id = ?")
            .run(ACCOUNT_COLORS[(id - 1) % ACCOUNT_COLORS.length], id);
          byName.set(name, id);
        }
      }
      db.prepare("DELETE FROM monthly_records WHERE year = ?").run(args.year);
      db.prepare("DELETE FROM monthly_rebates WHERE year = ?").run(args.year);
      for (const r of records) upsertRecord(args.year, r.month, byName.get(r.account), r.grossYuan, r.spendYuan);
      for (const r of args.rebates ?? []) {
        checkYearMonth(args.year, r.month);
        upsertRebate(args.year, r.month, checkYuan(r.amountYuan, "马登返投流"));
      }
    });
    return { ok: true, records: records.length };
  },
  exportZipBackup() {
    const { filename, bytes } = buildBackupZip();
    return { filename, base64: Buffer.from(bytes).toString("base64") };
  },
  listSnapshots() {
    const rows = db.prepare("SELECT * FROM backup_snapshots ORDER BY id DESC").all();
    return {
      snapshots: rows.map((row) => {
        let records = 0;
        try {
          const parsed = JSON.parse(row.payload);
          records = Array.isArray(parsed.records) ? parsed.records.length : 0;
        } catch { records = 0; }
        return {
          id: row.id, reason: row.reason,
          createdAt: new Date(row.created_at).toISOString(), records,
        };
      }),
    };
  },
  restoreSnapshot(args) {
    const row = db.prepare("SELECT * FROM backup_snapshots WHERE id = ?").get(args.id);
    if (!row) throw new Error("这份快照不存在或已被清理");
    const payload = validateBackup(JSON.parse(row.payload));
    snapshotBefore("回滚快照前");
    applyBackup(payload);
    return { ok: true };
  },
  getTelegramSettings() {
    const s = getSettings();
    return {
      enabled: s?.enabled === 1,
      chatId: s?.chat_id ?? "",
      sendTime: s?.send_time ?? "03:00",
      hasToken: Boolean(s?.bot_token),
      tokenMasked: s?.bot_token ? `••••••••${s.bot_token.slice(-4)}` : null,
      lastStatus: s?.last_status ?? null,
      lastSentAt: s?.last_sent_at ? new Date(s.last_sent_at).toISOString() : null,
    };
  },
  saveTelegramSettings(args) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(args.sendTime ?? ""))) {
      throw new Error("时间格式应为 HH:MM");
    }
    const existing = getSettings();
    const botToken = args.clearToken ? null : args.botToken ? String(args.botToken).trim() : existing?.bot_token ?? null;
    const chatId = String(args.chatId ?? "").trim() || null;
    if (args.enabled && (!botToken || !chatId)) {
      throw new Error("启用定时备份前，请先填好 Bot Token 和 Chat ID");
    }
    db.prepare(
      `INSERT INTO backup_settings (id, bot_token, chat_id, send_time, enabled, updated_at)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET bot_token = excluded.bot_token, chat_id = excluded.chat_id,
         send_time = excluded.send_time, enabled = excluded.enabled, updated_at = excluded.updated_at`,
    ).run(botToken, chatId, args.sendTime, args.enabled ? 1 : 0, nowMs());
    return { ok: true };
  },
  async sendTelegramBackupNow() {
    const { filename } = await sendTelegramBackup();
    return { ok: true, filename };
  },
  async runScheduledTelegramBackup() {
    return runScheduledTelegramBackup();
  },
};

// ---------- HTTP ----------
const indexHtml = readFileSync(join(rootDir, "public", "index.html"));
function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}
function authorized(req) {
  if (!APP_PASSWORD) return true;
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  return password === APP_PASSWORD;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
  }
  if (!authorized(req)) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="account-workbench"' });
    return res.end("需要密码");
  }
  if (req.method === "POST" && url.pathname === "/actions") {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 20_000_000) {
        return sendJson(res, 413, { error: { message: "请求太大了" } });
      }
    }
    try {
      const { action, args } = JSON.parse(raw || "{}");
      const handler = actions[action];
      if (!handler) return sendJson(res, 404, { error: { message: `未知操作 ${action}` } });
      const data = await handler(args ?? {});
      return sendJson(res, 200, { data });
    } catch (e) {
      return sendJson(res, 400, {
        error: { message: e instanceof Error ? e.message : "操作失败，请重试" },
      });
    }
  }
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(indexHtml);
  }
  return sendJson(res, 404, { error: { message: "没找到" } });
});
server.listen(PORT, () => {
  console.log(`账号收支工作台已启动: http://0.0.0.0:${PORT}  数据目录: ${DATA_DIR}`);
  if (!APP_PASSWORD) console.warn("⚠️ 未设置 APP_PASSWORD：任何人打开网址都能看账，公网部署请务必在 .env 里设置密码。");
});
