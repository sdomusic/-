import { useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Download,
  FileJson,
  FileSpreadsheet,
  History,
  Send,
  Upload,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";

const FIELDS = actionFields<typeof Actions>();

type ImportDraft = {
  filename: string;
  year: number;
  records: {
    month: number;
    account: string;
    grossYuan: number;
    spendYuan: number;
  }[];
  rebates: { month: number; amountYuan: number }[];
};
type BackupLike = {
  accounts: unknown[];
  records: { year?: number }[];
  rebates: unknown[];
};
type ConfirmState = {
  title: string;
  lines: string[];
  confirmLabel: string;
  run: () => void;
} | null;

const fmtYuan = (yuan: number) =>
  `¥${yuan.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;

function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseAmountCell(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const n = Number(String(value).replace(/[,，¥￥\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}
function parseMonthCell(value: unknown): number | null {
  if (value instanceof Date) return value.getMonth() + 1;
  if (typeof value === "number" && value >= 1 && value <= 12) {
    return Math.round(value);
  }
  const match = String(value ?? "").match(/(\d{1,2})\s*月/);
  if (match) {
    const m = Number(match[1]);
    return m >= 1 && m <= 12 ? m : null;
  }
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
}

async function parseExcelFile(file: File, fallbackYear: number): Promise<ImportDraft> {
  const XLSX = await import("xlsx");
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: "array", cellDates: true });
  const sheetName =
    workbook.SheetNames.find((n) => n.includes("收支")) ??
    workbook.SheetNames[0];
  if (!sheetName) throw new Error("表格里没有工作表");
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) throw new Error("表格读取失败，请确认文件没损坏");
  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    defval: null,
    raw: true,
  });
  let headerIndex = -1;
  let col = { month: 0, account: 1, gross: 2, spend: 3, rebate: 6 };
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const row = rows[i] ?? [];
    const texts = row.map((c) => String(c ?? ""));
    if (texts.some((t) => t.includes("毛收入")) && texts.some((t) => t.includes("投流"))) {
      headerIndex = i;
      const find = (keyword: string, fallback: number) => {
        const at = texts.findIndex((t) => t.includes(keyword));
        return at >= 0 ? at : fallback;
      };
      col = {
        month: find("月份", 0),
        account: find("账号", 1),
        gross: find("毛收入", 2),
        spend: find("投流费用", find("投流", 3)),
        rebate: find("返投流", 6),
      };
      break;
    }
  }
  if (headerIndex < 0) {
    throw new Error("没找到表头（需要有「毛收入」「投流费用」列），请用原表格式导入");
  }
  const records: ImportDraft["records"] = [];
  const rebateByMonth = new Map<number, number>();
  for (const row of rows.slice(headerIndex + 1)) {
    const account = String(row[col.account] ?? "").trim();
    if (!account || account.includes("合计") || account.includes("总计")) continue;
    const month = parseMonthCell(row[col.month]);
    if (month == null) continue;
    const gross = parseAmountCell(row[col.gross]);
    const spend = parseAmountCell(row[col.spend]);
    const rebate = parseAmountCell(row[col.rebate]);
    if (rebate != null && rebate > 0 && !rebateByMonth.has(month)) {
      rebateByMonth.set(month, rebate);
    }
    if (gross == null && spend == null) continue;
    if (gross == null || spend == null || gross < 0 || spend < 0) {
      throw new Error(`${month}月「${account}」毛收入/投流费用不完整或为负数，请检查表格`);
    }
    records.push({ month, account, grossYuan: gross, spendYuan: spend });
  }
  if (records.length === 0) throw new Error("表格里没有可导入的记录（毛收入和投流都为空）");
  const yearMatch =
    file.name.match(/20\d{2}/) ??
    sheetName.match(/20\d{2}/) ??
    rows
      .slice(0, 5)
      .flat()
      .map((c) => String(c ?? ""))
      .join(" ")
      .match(/20\d{2}/);
  return {
    filename: file.name,
    year: yearMatch ? Number(yearMatch[0]) : fallbackYear,
    records,
    rebates: [...rebateByMonth.entries()].map(([month, amountYuan]) => ({
      month,
      amountYuan,
    })),
  };
}

// 解析 ZIP（store / deflate），取出 backup.json。
async function extractBackupJsonFromZip(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("这个文件不是有效的 .zip 备份包");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.slice(offset + 46, offset + 46 + nameLen));
    if (name.endsWith("backup.json")) {
      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const data = bytes.slice(dataStart, dataStart + compSize);
      if (method === 0) return decoder.decode(data);
      if (method === 8) {
        const DS = (
          globalThis as {
            DecompressionStream?: new (format: string) => TransformStream;
          }
        ).DecompressionStream;
        if (!DS) throw new Error("当前浏览器不支持解压这个备份包，请换个浏览器再试");
        const stream = new Blob([data.buffer as ArrayBuffer])
          .stream()
          .pipeThrough(new DS("deflate-raw"));
        return await new Response(stream).text();
      }
      throw new Error("备份包压缩方式不支持，请用工作台导出的 .zip");
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error("备份包里没找到 backup.json，请确认是工作台导出的 .zip");
}

function backupSummary(backup: BackupLike): string[] {
  const years = [
    ...new Set(
      backup.records
        .map((r) => r.year)
        .filter((y): y is number => typeof y === "number"),
    ),
  ].sort((a, b) => a - b);
  return [
    `账号 ${backup.accounts.length} 个，月度记录 ${backup.records.length} 条，返投流 ${backup.rebates.length} 笔`,
    years.length > 0 ? `包含年份：${years.join("、")}` : "备份里没有月度记录",
  ];
}

export default function Tools({
  year,
  onExportCsv,
  onExportExcel,
  onDataChanged,
  flash,
}: {
  year: number;
  onExportCsv: () => void;
  onExportExcel: () => void;
  onDataChanged: (message: string) => void;
  flash: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [importDraft, setImportDraft] = useState<ImportDraft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [excelName, setExcelName] = useState("未选择文件");
  const [jsonName, setJsonName] = useState("未选择文件");
  const [zipName, setZipName] = useState("未选择文件");
  const excelInput = useRef<HTMLInputElement>(null);
  const jsonInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);

  const settings = useQuery({
    queryKey: ["telegram-settings"],
    queryFn: () => api.getTelegramSettings({}),
  });
  const snapshots = useQuery({
    queryKey: ["backup-snapshots"],
    queryFn: () => api.listSnapshots({}),
  });
  const refreshTools = () => {
    void queryClient.invalidateQueries({ queryKey: ["telegram-settings"] });
    void queryClient.invalidateQueries({ queryKey: ["backup-snapshots"] });
  };
  const fail = (e: unknown) =>
    flash(e instanceof Error ? e.message : "操作失败，请重试");

  const exportJson = useMutation({
    mutationFn: () => api.exportBackup({}),
    onSuccess: (backup) => {
      downloadBlob(
        `账号收支备份-${new Date().toISOString().slice(0, 10)}.json`,
        new Blob([JSON.stringify(backup, null, 2)], {
          type: "application/json;charset=utf-8",
        }),
      );
      flash("已导出 JSON 备份（全部年度）");
    },
    onError: fail,
  });
  const exportZip = useMutation({
    mutationFn: () => api.exportZipBackup({}),
    onSuccess: ({ filename, base64 }) => {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      downloadBlob(filename, new Blob([bytes.buffer as ArrayBuffer], { type: "application/zip" }));
      flash("已下载 ZIP 备份包");
    },
    onError: fail,
  });
  const restore = useMutation({
    mutationFn: (backup: never) => api.restoreBackup({ backup }),
    onSuccess: (res) => {
      setConfirm(null);
      refreshTools();
      onDataChanged(`已恢复备份：${res.accounts} 个账号、${res.records} 条记录`);
    },
    onError: fail,
  });
  const importYear = useMutation({
    mutationFn: (draft: ImportDraft) =>
      api.importYearData({
        year: draft.year,
        records: draft.records,
        rebates: draft.rebates,
      }),
    onSuccess: (res, draft) => {
      setConfirm(null);
      setImportDraft(null);
      refreshTools();
      onDataChanged(`已导入 ${draft.year} 年 ${res.records} 条记录`);
    },
    onError: fail,
  });
  const restoreSnapshot = useMutation({
    mutationFn: (id: number) => api.restoreSnapshot({ id }),
    onSuccess: () => {
      setConfirm(null);
      refreshTools();
      onDataChanged("已回滚到所选快照");
    },
    onError: fail,
  });

  const askRestoreBackup = (backup: unknown, source: string) => {
    const like = backup as BackupLike;
    if (
      !like ||
      !Array.isArray(like.accounts) ||
      !Array.isArray(like.records) ||
      !Array.isArray(like.rebates)
    ) {
      flash("这个文件不是工作台的 JSON 备份，无法恢复");
      return;
    }
    setConfirm({
      title: "确认恢复备份？",
      lines: [
        `来源：${source}`,
        ...backupSummary(like),
        "恢复将覆盖现有全部年度台账（账号、记录、返投流都会被备份内容替换）。",
        "操作前会自动留一份当前数据快照，恢复错了可以在下方「自动快照」里回滚。",
      ],
      confirmLabel: "确认覆盖恢复",
      run: () => restore.mutate(backup as never),
    });
  };

  const onExcelFile = async (file: File | undefined) => {
    if (!file) return;
    setExcelName(file.name);
    setBusy("正在解析表格…");
    try {
      const draft = await parseExcelFile(file, year);
      setImportDraft(draft);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
      if (excelInput.current) excelInput.current.value = "";
    }
  };
  const onJsonFile = async (file: File | undefined) => {
    if (!file) return;
    setJsonName(file.name);
    try {
      askRestoreBackup(JSON.parse(await file.text()), file.name);
    } catch {
      flash("JSON 文件解析失败，请确认是之前导出的备份文件");
    } finally {
      if (jsonInput.current) jsonInput.current.value = "";
    }
  };
  const onZipFile = async (file: File | undefined) => {
    if (!file) return;
    setZipName(file.name);
    if (/\.db$/i.test(file.name)) {
      flash("选 .zip 备份包即可恢复；单独的 .db 文件请在 Docker 部署版里放回 data 目录");
      if (zipInput.current) zipInput.current.value = "";
      return;
    }
    setBusy("正在读取备份包…");
    try {
      const text = await extractBackupJsonFromZip(file);
      askRestoreBackup(JSON.parse(text), file.name);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
      if (zipInput.current) zipInput.current.value = "";
    }
  };

  const draftTotals = importDraft
    ? {
        gross: importDraft.records.reduce((s, r) => s + r.grossYuan, 0),
        spend: importDraft.records.reduce((s, r) => s + r.spendYuan, 0),
        rebate: importDraft.rebates.reduce((s, r) => s + r.amountYuan, 0),
        accounts: [...new Set(importDraft.records.map((r) => r.account))],
      }
    : null;
  const anyPending =
    restore.isPending || importYear.isPending || restoreSnapshot.isPending;

  return (
    <div className="space-y-4">
      <section className="panel px-4 py-5 sm:px-6">
        <h2 className="text-base font-bold">Excel 导入、数据导出与备份</h2>
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
          支持直接上传 .xlsx / .xls 表格解析导入，或导出为 CSV / Excel / JSON 长期备份
        </p>

        <div className="mt-4 rounded-2xl border border-dashed border-[color-mix(in_srgb,var(--accent)_45%,var(--border))] bg-[var(--purple-soft)]/50 px-4 py-4">
          <p className="flex items-center gap-2 text-sm font-semibold">
            <FileSpreadsheet className="h-4 w-4 text-[var(--accent)]" aria-hidden />
            直接导入 Excel（.xlsx / .xls）
          </p>
          <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
            自动识别文件名/表格年份，并弹窗确认导入到对应年度（只替换该年度，不会误覆盖其他年份；导入前自动留快照）
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => excelInput.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium"
            >
              <Upload className="h-4 w-4" aria-hidden /> 选择文件
            </button>
            <span className="text-sm text-[var(--dim)]">{excelName}</span>
            <input
              ref={excelInput}
              type="file"
              accept=".xlsx,.xls"
              aria-label="选择要导入的 Excel 文件"
              className="hidden"
              onChange={(e) => void onExcelFile(e.target.files?.[0])}
            />
          </div>
        </div>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={onExportCsv}
            className="rounded-2xl border border-[var(--border)] px-4 py-4 text-left"
          >
            <span className="flex items-center gap-2 text-sm font-semibold">
              <Download className="h-4 w-4 text-[var(--accent)]" aria-hidden />
              导出 CSV 表格（{year} 年）
            </span>
            <span className="mt-1 block text-xs text-[var(--dim)]">
              含 BOM 编码，Excel 打开不乱码
            </span>
          </button>
          <button
            type="button"
            onClick={onExportExcel}
            className="rounded-2xl border border-[var(--border)] px-4 py-4 text-left"
          >
            <span className="flex items-center gap-2 text-sm font-semibold">
              <Download className="h-4 w-4 text-[var(--accent)]" aria-hidden />
              导出 Excel 表格（{year} 年）
            </span>
            <span className="mt-1 block text-xs text-[var(--dim)]">
              原表列序 + 合计行，可直接再导入
            </span>
          </button>
          <button
            type="button"
            disabled={exportJson.isPending}
            onClick={() => exportJson.mutate()}
            className="rounded-2xl border border-[var(--border)] px-4 py-4 text-left disabled:opacity-60 sm:col-span-2"
          >
            <span className="flex items-center gap-2 text-sm font-semibold">
              <FileJson className="h-4 w-4 text-[var(--accent)]" aria-hidden />
              {exportJson.isPending ? "正在生成…" : "导出 JSON 备份"}
            </span>
            <span className="mt-1 block text-xs text-[var(--dim)]">
              完整保留多年度数据与全部账号
            </span>
          </button>
        </div>

        <div className="mt-3 rounded-2xl border border-[var(--border)] bg-[var(--bg)]/60 px-4 py-4">
          <p className="text-sm font-semibold">从 JSON 备份恢复数据</p>
          <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
            选择之前导出的 .json 备份文件以恢复全部年度台账（覆盖现有数据，恢复前自动留快照）
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => jsonInput.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium"
            >
              <Upload className="h-4 w-4" aria-hidden /> 选择文件
            </button>
            <span className="text-sm text-[var(--dim)]">{jsonName}</span>
            <input
              ref={jsonInput}
              type="file"
              accept=".json,application/json"
              aria-label="选择 JSON 备份文件"
              className="hidden"
              onChange={(e) => void onJsonFile(e.target.files?.[0])}
            />
          </div>
        </div>
        {busy ? <p className="mt-3 text-sm text-[var(--dim)]">{busy}</p> : null}
      </section>

      <div className="grid gap-4 xl:grid-cols-2">
        <section className="panel px-4 py-5 sm:px-6">
          <h2 className="flex items-center gap-2 text-base font-bold">
            <Archive className="h-4 w-4 text-[var(--accent)]" aria-hidden />
            数据打包备份与恢复（.zip）
          </h2>
          <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
            打包完整数据快照（backup.json）与 CSV 表格，支持一键恢复
          </p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <button
              type="button"
              disabled={exportZip.isPending}
              onClick={() => exportZip.mutate()}
              className="rounded-2xl border border-[color-mix(in_srgb,var(--accent)_45%,var(--border))] px-4 py-4 text-left disabled:opacity-60"
            >
              <span className="text-sm font-semibold text-[var(--accent)]">
                {exportZip.isPending ? "正在打包…" : "下载备份包（.zip）"}
              </span>
              <span className="mt-1 block text-xs text-[var(--dim)]">
                打包 backup.json + CSV 快照
              </span>
            </button>
            <div className="rounded-2xl border border-[var(--border)] px-4 py-4">
              <p className="text-sm font-semibold">从备份恢复（.zip）</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => zipInput.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm font-medium"
                >
                  <Upload className="h-4 w-4" aria-hidden /> 选择文件
                </button>
                <span className="text-xs text-[var(--dim)]">{zipName}</span>
                <input
                  ref={zipInput}
                  type="file"
                  accept=".zip,.db"
                  aria-label="选择 ZIP 备份包"
                  className="hidden"
                  onChange={(e) => void onZipFile(e.target.files?.[0])}
                />
              </div>
            </div>
          </div>

          <h3 className="mt-6 flex items-center gap-2 text-sm font-bold">
            <History className="h-4 w-4 text-[var(--accent)]" aria-hidden />
            自动快照（可回滚）
          </h3>
          <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
            每次导入、恢复、回滚前都会自动留一份当前数据快照，最多保留 10 份。
          </p>
          {snapshots.isPending ? (
            <p className="mt-3 text-sm text-[var(--dim)]">正在读取快照…</p>
          ) : (snapshots.data?.snapshots.length ?? 0) === 0 ? (
            <p className="mt-3 text-sm text-[var(--dim)]">
              还没有快照，做过一次导入或恢复后会出现在这里。
            </p>
          ) : (
            <ul className="mt-3 divide-y divide-[var(--border)]">
              {snapshots.data?.snapshots.map((snap) => (
                <li key={snap.id} className="flex flex-wrap items-center gap-2 py-2.5">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{snap.reason}</p>
                    <p className="num text-xs text-[var(--dim)]">
                      {new Date(snap.createdAt).toLocaleString("zh-CN", {
                        hour12: false,
                      })}{" "}
                      · {snap.records} 条记录
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label={`回滚到快照：${snap.reason}`}
                    onClick={() =>
                      setConfirm({
                        title: "确认回滚到这份快照？",
                        lines: [
                          `快照：${snap.reason}（${new Date(snap.createdAt).toLocaleString("zh-CN", { hour12: false })}，${snap.records} 条记录）`,
                          "回滚将覆盖现有全部年度台账。",
                          "回滚前也会先留一份当前数据快照，滚错了还能再滚回来。",
                        ],
                        confirmLabel: "确认回滚",
                        run: () => restoreSnapshot.mutate(snap.id),
                      })
                    }
                    className="ml-auto rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm font-medium text-[var(--accent)]"
                  >
                    回滚到此快照
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <TelegramPanel
          settings={settings.data ?? null}
          loading={settings.isPending}
          flash={flash}
          onChanged={refreshTools}
        />
      </div>

      {importDraft && draftTotals ? (
        <Modal
          title="确认导入 Excel"
          onClose={() => setImportDraft(null)}
        >
          <div className="num space-y-2 text-sm leading-6">
            <p>
              文件：<strong>{importDraft.filename}</strong>
            </p>
            <p>
              解析出 {importDraft.records.length} 条记录，账号：
              {draftTotals.accounts.join("、")}
            </p>
            <p>
              毛收入 {fmtYuan(draftTotals.gross)} · 投流 {fmtYuan(draftTotals.spend)} ·
              马登返投流 {fmtYuan(draftTotals.rebate)}
            </p>
            <label className="block pt-1">
              <span className="mb-1 block text-xs font-medium text-[var(--dim)]">
                导入到年度（已按文件名/表格自动识别，可改）
              </span>
              <input
                aria-label="导入年度"
                {...FIELDS.importYearData.year}
                type="number"
                inputMode="numeric"
                value={importDraft.year}
                onChange={(e) =>
                  setImportDraft({
                    ...importDraft,
                    year: Number(e.target.value) || importDraft.year,
                  })
                }
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-base outline-none focus:border-[var(--accent)]"
              />
            </label>
            <p className="rounded-xl bg-[#fdf6e0] px-3 py-2 text-[#7a5a08]">
              导入将替换 {importDraft.year} 年现有的全部记录和返投流，其他年份不动；导入前会自动留一份当前数据快照，可回滚。
            </p>
          </div>
          <div className="mt-5 flex gap-2">
            <button
              type="button"
              onClick={() => setImportDraft(null)}
              className="flex-1 rounded-full border border-[var(--border)] py-2.5 text-sm font-medium"
            >
              取消
            </button>
            <button
              type="button"
              disabled={importYear.isPending}
              onClick={() => importYear.mutate(importDraft)}
              className="flex-1 rounded-full bg-[var(--accent)] py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
            >
              {importYear.isPending
                ? "导入中…"
                : `确认导入到 ${importDraft.year} 年`}
            </button>
          </div>
        </Modal>
      ) : null}

      {confirm ? (
        <Modal title={confirm.title} onClose={() => setConfirm(null)}>
          <ul className="list-disc space-y-1.5 pl-5 text-sm leading-6 text-[var(--dim)]">
            {confirm.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="mt-5 flex gap-2">
            <button
              type="button"
              onClick={() => setConfirm(null)}
              className="flex-1 rounded-full border border-[var(--border)] py-2.5 text-sm font-medium"
            >
              先不操作
            </button>
            <button
              type="button"
              disabled={anyPending}
              onClick={confirm.run}
              className="flex-1 rounded-full bg-[#c0392b] py-2.5 text-sm font-semibold text-white disabled:opacity-60"
            >
              {anyPending ? "处理中…" : confirm.confirmLabel}
            </button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

function Modal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-4 sm:items-center">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-md rounded-3xl bg-[var(--surface)] p-5 pb-safe"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-bold">{title}</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] text-lg leading-none"
          >
            ×
          </button>
        </div>
        <div className="mt-3">{children}</div>
      </div>
    </div>
  );
}

function TelegramPanel({
  settings,
  loading,
  flash,
  onChanged,
}: {
  settings: {
    enabled: boolean;
    chatId: string;
    sendTime: string;
    hasToken: boolean;
    tokenMasked: string | null;
    lastStatus: string | null;
    lastSentAt: string | null;
  } | null;
  loading: boolean;
  flash: (message: string) => void;
  onChanged: () => void;
}) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [chatId, setChatId] = useState<string | null>(null);
  const [sendTime, setSendTime] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const enabledValue = enabled ?? settings?.enabled ?? false;
  const chatIdValue = chatId ?? settings?.chatId ?? "";
  const sendTimeValue = sendTime ?? settings?.sendTime ?? "03:00";

  const save = useMutation({
    mutationFn: (clearToken: boolean) =>
      api.saveTelegramSettings({
        enabled: clearToken ? false : enabledValue,
        chatId: chatIdValue.trim(),
        sendTime: sendTimeValue,
        botToken: token.trim() || undefined,
        clearToken,
      }),
    onSuccess: (_res, clearToken) => {
      setToken("");
      if (clearToken) setEnabled(false);
      onChanged();
      flash(clearToken ? "已清除 Bot Token 并停用定时备份" : "已保存 Telegram 备份设置");
    },
    onError: (e) => flash(e instanceof Error ? e.message : "保存失败，请重试"),
  });
  const sendNow = useMutation({
    mutationFn: () => api.sendTelegramBackupNow({}),
    onSuccess: () => {
      onChanged();
      flash("备份包已发送到 Telegram");
    },
    onError: (e) => {
      onChanged();
      flash(e instanceof Error ? e.message : "发送失败，请重试");
    },
  });

  const inputCls =
    "num w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-base outline-none focus:border-[var(--accent)]";
  const labelCls = "mb-1 block text-xs font-medium text-[var(--dim)]";

  return (
    <section className="panel px-4 py-5 sm:px-6">
      <div className="flex flex-wrap items-start gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-base font-bold">
            <Send className="h-4 w-4 text-[var(--accent)]" aria-hidden />
            Telegram 夜间自动备份
          </h2>
          <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
            每天定时将备份包 .zip 发送到你的 TG 机器人（北京时间）
          </p>
        </div>
        <label className="ml-auto flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            aria-label="启用 Telegram 定时备份"
            checked={enabledValue}
            onChange={(e) => setEnabled(e.target.checked)}
            className="h-4 w-4 accent-[var(--accent)]"
          />
          启用定时
        </label>
      </div>

      {loading ? (
        <p className="mt-4 text-sm text-[var(--dim)]">正在读取设置…</p>
      ) : (
        <>
          <div className="mt-4 grid gap-3 sm:grid-cols-[1.4fr_1fr_0.7fr]">
            <div>
              <label htmlFor="tg-token" className={labelCls}>
                Bot Token{settings?.hasToken ? `（已保存 ${settings.tokenMasked}）` : ""}
              </label>
              <input
                id="tg-token"
                {...FIELDS.saveTelegramSettings.botToken}
                aria-label="Bot Token"
                type="password"
                autoComplete="off"
                placeholder={
                  settings?.hasToken ? "留空表示不修改" : "粘贴 BotFather 给的 Token"
                }
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="tg-chat" className={labelCls}>
                Chat ID
              </label>
              <input
                id="tg-chat"
                {...FIELDS.saveTelegramSettings.chatId}
                aria-label="Chat ID"
                inputMode="numeric"
                placeholder="例如 123456789"
                value={chatIdValue}
                onChange={(e) => setChatId(e.target.value)}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="tg-time" className={labelCls}>
                每天时间
              </label>
              <input
                id="tg-time"
                aria-label="每天发送时间"
                type="time"
                value={sendTimeValue}
                onChange={(e) => setSendTime(e.target.value)}
                className={inputCls}
              />
            </div>
          </div>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            Token 只保存在服务器端，页面上只显示掩码、不会回显明文。先在 Telegram 里给你的机器人发一条消息，再填 Chat ID。
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <p className="num text-xs text-[var(--dim)]">
              最近备份状态：
              {settings?.lastStatus
                ? `${settings.lastStatus}${settings.lastSentAt ? `（${new Date(settings.lastSentAt).toLocaleString("zh-CN", { hour12: false })}）` : ""}`
                : "还没有发送过"}
            </p>
            <div className="ml-auto flex flex-wrap gap-2">
              {settings?.hasToken ? (
                <button
                  type="button"
                  disabled={save.isPending}
                  onClick={() => save.mutate(true)}
                  className="rounded-xl px-3 py-2 text-sm font-medium text-[#c0392b] disabled:opacity-60"
                >
                  清除 Token
                </button>
              ) : null}
              <button
                type="button"
                disabled={save.isPending}
                onClick={() => save.mutate(false)}
                className="rounded-xl border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-60"
              >
                {save.isPending ? "保存中…" : "保存设置"}
              </button>
              <button
                type="button"
                disabled={sendNow.isPending}
                onClick={() => sendNow.mutate()}
                className="rounded-xl bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
              >
                {sendNow.isPending ? "发送中…" : "立即发送一次到 TG"}
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
