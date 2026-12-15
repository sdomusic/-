import {
  Suspense,
  lazy,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import {
  BarChart3,
  BookOpenText,
  CalendarDays,
  LayoutGrid,
  Plus,
  TrendingUp,
  Users,
  Wrench,
} from "lucide-react";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const Charts = lazy(() => import("./Charts"));
const Tools = lazy(() => import("./Tools"));

const FIELDS = actionFields<typeof Actions>();

type Dashboard = ApiResponse<typeof api, "getDashboard">;
type Account = Dashboard["accounts"][number];
type RecordRow = Dashboard["records"][number];
type Tab = "overview" | "ledger" | "history" | "tools";
type RangeKey = "year" | "h1" | "h2" | "last3" | "last6";

const ACCOUNT_COLORS = [
  "#6d5df6",
  "#07976a",
  "#e07b1f",
  "#2e5fa3",
  "#b3402e",
  "#178a50",
  "#a34a7a",
  "#5b7a1e",
];
// 颜色绑定账号本身（存库里），旧账号没存颜色时按 id 取，增删/排序不串色。
const colorOf = (account: Account) =>
  account.color ??
  ACCOUNT_COLORS[(account.id - 1) % ACCOUNT_COLORS.length] ??
  "#6d5df6";

const fmtYuan = (cents: number) => {
  const yuan = cents / 100;
  const text = yuan.toLocaleString("zh-CN", {
    minimumFractionDigits: Number.isInteger(yuan) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `¥${text}`;
};
const roiOf = (grossCents: number, spendCents: number) =>
  spendCents > 0 ? grossCents / spendCents : null;

function roiStyle(roi: number | null): { bg: string; fg: string; label: string } {
  if (roi == null) return { bg: "#e8ecf1", fg: "#66736c", label: "—" };
  if (roi >= 1.5) return { bg: "#dcf2e4", fg: "#0e6b3a", label: "健康" };
  if (roi >= 1.2) return { bg: "#fbeecd", fg: "#8a5a08", label: "一般" };
  return { bg: "#fbe3de", fg: "#a02c1c", label: "警示" };
}

function RoiPill({ roi, showLabel = false }: { roi: number | null; showLabel?: boolean }) {
  const s = roiStyle(roi);
  return (
    <span
      className="num inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold"
      style={{ background: s.bg, color: s.fg }}
    >
      {roi == null ? "ROI —" : `ROI ${roi.toFixed(2)}`}
      {showLabel && roi != null ? <span>{s.label}</span> : null}
    </span>
  );
}

// 支持粘贴千分位逗号、全角数字/逗号/小数点、¥ 符号和空格。
function parseAmount(text: string): number | null {
  const normalized = text
    .replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 0xff10))
    .replace(/．/g, ".")
    .replace(/[,，、\s¥￥]/g, "");
  if (normalized === "") return null;
  const n = Number(normalized);
  return Number.isFinite(n) && n >= 0 ? n : Number.NaN;
}

type Sheet =
  | { kind: "month"; year: number; month: number }
  | { kind: "record"; record: RecordRow | null; presetMonth: number }
  | { kind: "rebate"; month: number }
  | { kind: "accounts" }
  | null;

const TABS: { key: Tab; label: string; icon: typeof LayoutGrid }[] = [
  { key: "overview", label: "总览看板", icon: LayoutGrid },
  { key: "ledger", label: "台账录入", icon: BookOpenText },
  { key: "history", label: "历年收益", icon: TrendingUp },
  { key: "tools", label: "备份与工具", icon: Wrench },
];

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("overview");
  const [yearSel, setYearSel] = useState<number | null>(null);
  const [scopeAccount, setScopeAccount] = useState<number>(0);
  const [range, setRange] = useState<RangeKey>("year");
  const [sheet, setSheet] = useState<Sheet>(null);
  const [confirmDelete, setConfirmDelete] = useState<RecordRow | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [undoRecord, setUndoRecord] = useState<RecordRow | null>(null);
  const [detailView, setDetailView] = useState<"list" | "matrix">("list");
  const [accountFilter, setAccountFilter] = useState<number>(0);
  const [expandedOverride, setExpandedOverride] = useState<
    Record<number, boolean>
  >({});
  const noticeTimer = useRef<number | null>(null);

  const dashboard = useQuery({
    queryKey: ["dashboard", yearSel],
    queryFn: () => api.getDashboard(yearSel == null ? {} : { year: yearSel }),
  });
  const yearly = useQuery({
    queryKey: ["yearly-summary"],
    queryFn: () => api.getYearlySummary({}),
    enabled: tab === "history",
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    void queryClient.invalidateQueries({ queryKey: ["yearly-summary"] });
  };
  const flash = (text: string, undo: RecordRow | null = null) => {
    setNotice(text);
    setUndoRecord(undo);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(
      () => {
        setNotice(null);
        setUndoRecord(null);
      },
      undo ? 9000 : 3600,
    );
  };

  const deleteMutation = useMutation({
    mutationFn: (record: RecordRow) => api.deleteRecord({ id: record.id }),
    onSuccess: (_res, record) => {
      setConfirmDelete(null);
      invalidate();
      flash("已删除这条记录", record);
    },
    onError: (e) => flash(e instanceof Error ? e.message : "删除失败，请重试"),
  });
  const undoMutation = useMutation({
    mutationFn: (record: RecordRow) =>
      api.restoreRecord({
        year: record.year,
        month: record.month,
        accountId: record.accountId,
        grossYuan: record.grossCents / 100,
        spendYuan: record.spendCents / 100,
      }),
    onSuccess: () => {
      invalidate();
      flash("已恢复删除的记录");
    },
    onError: (e) => flash(e instanceof Error ? e.message : "恢复失败，请重试"),
  });

  useEffect(() => {
    if (!confirmDelete) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConfirmDelete(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmDelete]);

  const data = dashboard.data;

  const derived = useMemo(() => {
    if (!data) return null;
    const rebateByMonth = new Map<number, number>();
    for (const r of data.rebates) rebateByMonth.set(r.month, r.amountCents);
    const recordsByMonth = new Map<number, RecordRow[]>();
    for (const r of data.records) {
      const list = recordsByMonth.get(r.month) ?? [];
      list.push(r);
      recordsByMonth.set(r.month, list);
    }
    let cumulative = 0;
    const months = Array.from({ length: 12 }, (_, i) => {
      const month = i + 1;
      const rows = recordsByMonth.get(month) ?? [];
      const gross = rows.reduce((s, r) => s + r.grossCents, 0);
      const spend = rows.reduce((s, r) => s + r.spendCents, 0);
      const rebate = rebateByMonth.get(month) ?? 0;
      const net = gross - spend;
      const actual = net + rebate;
      const hasData = rows.length > 0 || rebate !== 0;
      if (hasData) cumulative += actual;
      return {
        month,
        rows,
        gross,
        spend,
        net,
        rebate,
        actual,
        hasData,
        cumulative: hasData ? cumulative : null,
        rebateShare: actual > 0 && rebate > 0 ? (rebate / actual) * 100 : null,
      };
    });
    const totals = months.reduce(
      (acc, m) => ({
        gross: acc.gross + m.gross,
        spend: acc.spend + m.spend,
        net: acc.net + m.net,
        rebate: acc.rebate + m.rebate,
        actual: acc.actual + m.actual,
      }),
      { gross: 0, spend: 0, net: 0, rebate: 0, actual: 0 },
    );
    const accountStats = data.accounts.map((account) => {
      const rows = data.records.filter((r) => r.accountId === account.id);
      const gross = rows.reduce((s, r) => s + r.grossCents, 0);
      const spend = rows.reduce((s, r) => s + r.spendCents, 0);
      const net = gross - spend;
      return {
        account,
        color: colorOf(account),
        months: rows.length,
        gross,
        spend,
        net,
        roi: roiOf(gross, spend),
        netShare: totals.net !== 0 ? (net / totals.net) * 100 : null,
        margin: gross > 0 ? (net / gross) * 100 : null,
      };
    });
    const filledMonths = months.filter((m) => m.rows.length > 0);
    const latest = filledMonths[filledMonths.length - 1] ?? null;
    const previous = filledMonths[filledMonths.length - 2] ?? null;
    const bestActual =
      filledMonths.length > 0
        ? filledMonths.reduce((a, b) => (b.actual > a.actual ? b : a))
        : null;
    const firstEmpty = months.find((m) => m.rows.length === 0)?.month ?? 12;
    const roiWindow = (list: typeof filledMonths) =>
      roiOf(
        list.reduce((s, m) => s + m.gross, 0),
        list.reduce((s, m) => s + m.spend, 0),
      );
    const last3 = filledMonths.slice(-3);
    const prev3 = filledMonths.slice(-6, -3);
    return {
      months,
      totals,
      accountStats,
      rebateByMonth,
      filledCount: filledMonths.length,
      filledMonths,
      latest,
      previous,
      bestActual,
      firstEmpty,
      overallRoi: roiOf(totals.gross, totals.spend),
      last3Roi: last3.length > 0 ? roiWindow(last3) : null,
      last3Label:
        last3.length > 0
          ? `近${last3.length}个月（${last3[0]?.month}–${last3[last3.length - 1]?.month}月）`
          : null,
      prev3Roi: prev3.length > 0 ? roiWindow(prev3) : null,
    };
  }, [data]);

  if (dashboard.isPending) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center text-sm text-[var(--dim)]">
        <SafeAreaTopScrim />
        正在打开账本…
      </div>
    );
  }
  if (dashboard.error || !data || !derived) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center">
        <SafeAreaTopScrim />
        <p className="text-sm text-[var(--text)]">账本没打开，请重试。</p>
        <button
          type="button"
          onClick={() => void dashboard.refetch()}
          className="mt-4 rounded-full bg-[var(--accent)] px-5 py-2 text-sm font-semibold text-[var(--on-accent)]"
        >
          重新加载
        </button>
      </div>
    );
  }

  const { year } = data;
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;
  const yearOptions = [
    ...new Set([
      ...data.years,
      year,
      currentYear - 5,
      currentYear - 4,
      currentYear - 3,
      currentYear - 2,
      currentYear - 1,
      currentYear,
      currentYear + 1,
    ]),
  ].sort((a, b) => a - b);
  const accountName = (id: number) =>
    data.accounts.find((a) => a.id === id)?.name ?? "已删除账号";
  const accountColor = (id: number) =>
    derived.accountStats.find((s) => s.account.id === id)?.color ?? "#6d5df6";
  const activeAccounts = data.accounts.filter((a) => !a.archived);
  const scopeName =
    scopeAccount === 0 ? "全部账号" : accountName(scopeAccount);

  // ---- 筛选范围（账号 + 时间）联动所有 KPI / 图表 / 账号汇总 ----
  const rangeMonths =
    range === "h1"
      ? [1, 2, 3, 4, 5, 6]
      : range === "h2"
        ? [7, 8, 9, 10, 11, 12]
        : range === "last3"
          ? derived.filledMonths.slice(-3).map((m) => m.month)
          : range === "last6"
            ? derived.filledMonths.slice(-6).map((m) => m.month)
            : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const rangeLabel =
    range === "h1"
      ? "上半年（1–6月）"
      : range === "h2"
        ? "下半年（7–12月）"
        : range === "last3"
          ? `近3个有数据月`
          : range === "last6"
            ? `近6个有数据月`
            : "全年（1–12月）";
  let filteredCumulative = 0;
  const filteredMonths = derived.months
    .filter((m) => rangeMonths.includes(m.month))
    .map((m) => {
      const rows =
        scopeAccount === 0
          ? m.rows
          : m.rows.filter((r) => r.accountId === scopeAccount);
      const gross = rows.reduce((s, r) => s + r.grossCents, 0);
      const spend = rows.reduce((s, r) => s + r.spendCents, 0);
      // 马登返投流是每月一笔、不分账号：单账号筛选时不计入，避免把全月返点算到一个账号头上。
      const rebate = scopeAccount === 0 ? m.rebate : 0;
      const net = gross - spend;
      const actual = net + rebate;
      const hasData = rows.length > 0 || rebate !== 0;
      if (hasData) filteredCumulative += actual;
      return {
        month: m.month,
        rows,
        gross,
        spend,
        net,
        rebate,
        actual,
        hasData,
        cumulative: hasData ? filteredCumulative : null,
      };
    });
  const fTotals = filteredMonths.reduce(
    (acc, m) => ({
      gross: acc.gross + m.gross,
      spend: acc.spend + m.spend,
      net: acc.net + m.net,
      rebate: acc.rebate + m.rebate,
      actual: acc.actual + m.actual,
    }),
    { gross: 0, spend: 0, net: 0, rebate: 0, actual: 0 },
  );
  const directRoi = roiOf(fTotals.gross, fTotals.spend);
  const combinedRoi =
    fTotals.spend > 0 ? (fTotals.gross + fTotals.rebate) / fTotals.spend : null;
  const rebateRate =
    fTotals.spend > 0 ? (fTotals.rebate / fTotals.spend) * 100 : null;
  const rangeNetAll = derived.months
    .filter((m) => rangeMonths.includes(m.month))
    .reduce((s, m) => s + m.net, 0);
  const filteredAccountStats = data.accounts
    .filter((a) => scopeAccount === 0 || a.id === scopeAccount)
    .map((account) => {
      const rows = data.records.filter(
        (r) => r.accountId === account.id && rangeMonths.includes(r.month),
      );
      const gross = rows.reduce((s, r) => s + r.grossCents, 0);
      const spend = rows.reduce((s, r) => s + r.spendCents, 0);
      const net = gross - spend;
      return {
        account,
        color: colorOf(account),
        months: rows.length,
        gross,
        spend,
        net,
        roi: roiOf(gross, spend),
        netShare: rangeNetAll !== 0 ? (net / rangeNetAll) * 100 : null,
        margin: gross > 0 ? (net / gross) * 100 : null,
      };
    });

  const monthlyChart = filteredMonths.map((m) => ({
    label: `${m.month}月`,
    毛收入: m.rows.length > 0 ? m.gross / 100 : null,
    投流费用: m.rows.length > 0 ? m.spend / 100 : null,
    实际收入: m.hasData ? m.actual / 100 : null,
    累计实际收入: m.cumulative == null ? null : m.cumulative / 100,
  }));
  const roiAccounts =
    scopeAccount === 0
      ? data.accounts
      : data.accounts.filter((a) => a.id === scopeAccount);
  const roiChart = derived.months
    .filter((m) => rangeMonths.includes(m.month))
    .map((m) => {
      const point: Record<string, number | string | null> & { label: string } = {
        label: `${m.month}月`,
      };
      for (const account of roiAccounts) {
        const row = m.rows.find((r) => r.accountId === account.id);
        point[account.name] = row ? roiOf(row.grossCents, row.spendCents) : null;
      }
      return point;
    });
  const profitChart = filteredMonths.map((m) => ({
    label: `${m.month}月`,
    直接净收入: m.hasData ? m.net / 100 : null,
    马登返投流: m.hasData ? m.rebate / 100 : null,
  }));
  const rebateChart = derived.months
    .filter((m) => rangeMonths.includes(m.month))
    .map((m) => ({
      label: `${m.month}月`,
      返投流占比: m.hasData ? (m.rebateShare ?? 0) : null,
    }));
  const rebateShare =
    derived.totals.actual > 0
      ? (derived.totals.rebate / derived.totals.actual) * 100
      : null;

  const missingMonths =
    year < currentYear
      ? derived.months.filter((m) => m.rows.length === 0).map((m) => m.month)
      : year === currentYear
        ? derived.months
            .filter((m) => m.month < currentMonth && m.rows.length === 0)
            .map((m) => m.month)
        : [];
  const latestRoi = derived.latest
    ? roiOf(derived.latest.gross, derived.latest.spend)
    : null;
  const previousRoi = derived.previous
    ? roiOf(derived.previous.gross, derived.previous.spend)
    : null;
  const roiDeltaText = (current: number | null, base: number | null) => {
    if (current == null || base == null) return null;
    const delta = current - base;
    const sign = delta > 0 ? "+" : "";
    return `${sign}${delta.toFixed(2)}`;
  };
  const defaultExpanded = new Set(
    derived.filledMonths.slice(-3).map((m) => m.month),
  );

  const exportRows = () => {
    const rows: (string | number)[][] = [
      ["月份", "账号", "毛收入", "投流费用", "净收入", "ROI", "马登返投流", "实际收入"],
    ];
    for (const m of derived.months) {
      m.rows.forEach((r, index) => {
        const roi = roiOf(r.grossCents, r.spendCents);
        rows.push([
          `${m.month}月`,
          accountName(r.accountId),
          r.grossCents / 100,
          r.spendCents / 100,
          (r.grossCents - r.spendCents) / 100,
          roi == null ? "" : Number(roi.toFixed(2)),
          index === 0 ? m.rebate / 100 : "",
          index === 0 ? m.actual / 100 : "",
        ]);
      });
      if (m.rows.length === 0 && m.rebate !== 0) {
        rows.push([`${m.month}月`, "", "", "", "", "", m.rebate / 100, m.actual / 100]);
      }
    }
    const t = derived.totals;
    rows.push([
      "合计",
      "",
      t.gross / 100,
      t.spend / 100,
      t.net / 100,
      derived.overallRoi == null ? "" : Number(derived.overallRoi.toFixed(2)),
      t.rebate / 100,
      t.actual / 100,
    ]);
    return rows;
  };
  const download = (filename: string, content: string, type: string) => {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const exportCsv = () => {
    const escape = (v: string | number) =>
      typeof v === "string" && /[",\n]/.test(v)
        ? `"${v.replace(/"/g, '""')}"`
        : String(v);
    const csv =
      "﻿" +
      exportRows()
        .map((row) => row.map(escape).join(","))
        .join("\r\n");
    download(`${year}年账号收支.csv`, csv, "text/csv;charset=utf-8");
    flash(`已导出 ${year} 年 CSV`);
  };
  const exportExcel = () => {
    const escapeXml = (v: string) =>
      v
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    const body = exportRows()
      .map(
        (row) =>
          "<Row>" +
          row
            .map((cell) =>
              typeof cell === "number"
                ? `<Cell><Data ss:Type="Number">${cell}</Data></Cell>`
                : `<Cell><Data ss:Type="String">${escapeXml(cell)}</Data></Cell>`,
            )
            .join("") +
          "</Row>",
      )
      .join("");
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">` +
      `<Worksheet ss:Name="账号收支统计"><Table>${body}</Table></Worksheet></Workbook>`;
    download(
      `${year}年账号收支.xls`,
      xml,
      "application/vnd.ms-excel;charset=utf-8",
    );
    flash(`已导出 ${year} 年 Excel`);
  };

  const openQuickEntry = () =>
    setSheet({ kind: "month", year: currentYear, month: currentMonth });

  const missingBanner =
    missingMonths.length > 0 ? (
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[#e8c87a] bg-[#fdf6e0] px-4 py-3 text-sm text-[#7a5a08]">
        <span className="font-medium">
          {year} 年有 {missingMonths.length} 个月还没记：
        </span>
        {missingMonths.map((m) => (
          <button
            key={m}
            type="button"
            aria-label={`补录${year}年${m}月`}
            onClick={() => setSheet({ kind: "month", year, month: m })}
            className="num rounded-full bg-white/70 px-3 py-1 font-semibold"
          >
            补录 {m}月
          </button>
        ))}
      </div>
    ) : null;

  const accountSummary = (
    <section className="panel h-full px-4 py-5 sm:px-5">
      <h2 className="text-[15px] font-bold leading-5">分账号累计表现汇总</h2>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
        按当前筛选时间范围（{rangeLabel}）实时计算各账号贡献；条形为直接净利占比
      </p>
      <div
        className={`mt-4 grid gap-3 ${filteredAccountStats.length > 1 ? "sm:grid-cols-2 lg:grid-cols-3" : "sm:grid-cols-1"}`}
      >
        {filteredAccountStats.map((s) => (
          <article
            key={s.account.id}
            className="rounded-2xl border border-[var(--border)] bg-[var(--bg)]/50 px-4 py-4"
          >
            <header className="flex items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: s.color }}
                aria-hidden
              />
              <h3 className="truncate font-bold">{s.account.name}</h3>
              {s.account.archived ? (
                <span className="rounded-full bg-[var(--tab-track)] px-2 py-0.5 text-xs text-[var(--dim)]">
                  已停用
                </span>
              ) : null}
              <span className="num ml-auto shrink-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-xs text-[var(--dim)]">
                {s.months}个月
              </span>
            </header>
            <dl className="num mt-4 space-y-2 text-sm">
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-[var(--dim)]">累计毛收入</dt>
                <dd className="font-semibold">{fmtYuan(s.gross)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-[var(--dim)]">累计投流</dt>
                <dd className="font-semibold">{fmtYuan(s.spend)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-[var(--dim)]">直接净收入</dt>
                <dd
                  className="font-semibold"
                  style={{ color: s.net < 0 ? "#c0392b" : "var(--accent)" }}
                >
                  {fmtYuan(s.net)}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-[var(--dim)]">整体 ROI</dt>
                <dd
                  className="font-bold"
                  style={{ color: roiStyle(s.roi).fg }}
                >
                  {s.roi == null ? "—" : s.roi.toFixed(2)}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-[var(--dim)]">利润率（净/毛）</dt>
                <dd>{s.margin == null ? "—" : `${s.margin.toFixed(0)}%`}</dd>
              </div>
            </dl>
            <div className="mt-5">
              <div className="num flex items-baseline justify-between text-xs text-[var(--dim)]">
                <span>直接净利占比</span>
                <span className="font-semibold text-[var(--text)]">
                  {s.netShare == null ? "—" : `${s.netShare.toFixed(0)}%`}
                </span>
              </div>
              <div
                className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--border)]"
                role="img"
                aria-label={`${s.account.name}直接净利占比 ${s.netShare == null ? "—" : `${s.netShare.toFixed(0)}%`}`}
              >
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.min(100, Math.max(0, s.netShare ?? 0))}%`,
                    background: s.color,
                  }}
                />
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  );

  const insights = (
    <section className="panel h-full px-4 py-5 sm:px-5">
      <h2 className="text-[15px] font-bold leading-5">近况速览</h2>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
        全年平均数容易掩盖最近几个月的变化，这里单独看近况（{year} 年全账号口径）
      </p>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <InsightCard
          label={derived.last3Label ? `${derived.last3Label} ROI` : "近3个月 ROI"}
          value={derived.last3Roi == null ? "—" : derived.last3Roi.toFixed(2)}
          sub={
            roiDeltaText(derived.last3Roi, derived.prev3Roi)
              ? `较前3个月 ${roiDeltaText(derived.last3Roi, derived.prev3Roi)}`
              : "数据不足 6 个月，暂无对比"
          }
          tone={
            derived.last3Roi == null
              ? undefined
              : derived.last3Roi < 1.2
                ? "#c0392b"
                : derived.last3Roi < 1.5
                  ? "#b97a0c"
                  : "var(--green)"
          }
        />
        <InsightCard
          label={
            derived.latest ? `最近 ${derived.latest.month}月实际收入` : "最近月实际收入"
          }
          value={derived.latest ? fmtYuan(derived.latest.actual) : "—"}
          sub={
            derived.latest
              ? `ROI ${latestRoi?.toFixed(2) ?? "—"}${roiDeltaText(latestRoi, previousRoi) ? `（环比 ${roiDeltaText(latestRoi, previousRoi)}）` : ""}`
              : "还没有记录"
          }
        />
        <InsightCard
          label="马登返投流占实际收入"
          value={rebateShare == null ? "—" : `${rebateShare.toFixed(0)}%`}
          sub={
            derived.latest?.rebateShare != null
              ? `${derived.latest.month}月已占 ${derived.latest.rebateShare.toFixed(0)}%`
              : "全年口径"
          }
          tone={
            derived.latest?.rebateShare != null &&
            derived.latest.rebateShare >= 50
              ? "#c0392b"
              : undefined
          }
        />
        <InsightCard
          label="实际收入最高月份"
          value={
            derived.bestActual
              ? `${derived.bestActual.month}月 ${fmtYuan(derived.bestActual.actual)}`
              : "—"
          }
          sub={
            derived.bestActual
              ? `净 ${fmtYuan(derived.bestActual.net)} ＋ 返投流 ${fmtYuan(derived.bestActual.rebate)}`
              : "还没有记录"
          }
        />
      </div>
    </section>
  );

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim />
      <header className="sticky top-0 z-40 border-b border-[var(--border)] bg-[var(--header)] backdrop-blur">
        <div className="mx-auto flex w-full max-w-[1240px] flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-white"
              style={{
                background: "linear-gradient(135deg, #7c6cf5, #5a4ae0)",
              }}
              aria-hidden
            >
              <BarChart3 className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <p className="truncate text-[17px] font-bold leading-5">
                账号收支统计工作台
              </p>
              <p className="hidden truncate text-xs text-[var(--dim)] sm:block">
                多年度毛收入、投流 ROI、返点率与综合收益管理
              </p>
            </div>
          </div>
          <label className="flex items-center gap-2">
            <span className="sr-only">选择年份</span>
            <select
              aria-label="选择年份"
              value={year}
              onChange={(e) => setYearSel(Number(e.target.value))}
              className="num rounded-lg border border-[color-mix(in_srgb,var(--accent)_45%,var(--border))] bg-[var(--surface)] px-2.5 py-1.5 text-sm font-semibold text-[var(--accent)]"
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y} 年
                </option>
              ))}
            </select>
            <CalendarDays
              className="hidden h-4 w-4 text-[var(--dim)] sm:block"
              aria-hidden
            />
          </label>
          <span className="hidden items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--green)_35%,var(--border))] bg-[var(--green-soft)] px-2.5 py-1 text-xs font-medium text-[var(--green)] md:inline-flex">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--green)]" aria-hidden />
            数据已保存
          </span>
          <nav
            aria-label="工作台页面"
            className="order-3 grid w-full grid-cols-4 gap-1 rounded-xl bg-[var(--tab-track)] p-1 lg:order-none lg:ml-auto lg:flex lg:w-auto"
          >
            {TABS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                type="button"
                aria-pressed={tab === key}
                onClick={() => setTab(key)}
                className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 py-2 text-[13px] font-medium transition-colors sm:gap-1.5 sm:px-3 sm:text-sm ${
                  tab === key
                    ? "bg-[#151b26] font-semibold text-white shadow-sm"
                    : "text-[var(--dim)]"
                }`}
              >
                <Icon className="h-4 w-4" aria-hidden />
                {label}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1240px] space-y-4 px-3 pb-28 pt-4 sm:px-5 sm:pt-5">
        {tab === "overview" ? (
          <>
            <section className="panel flex flex-wrap items-center gap-2.5 px-4 py-3.5 sm:px-5">
              <span className="text-sm text-[var(--dim)]">筛选范围</span>
              <select
                aria-label="按账号筛选总览"
                value={scopeAccount}
                onChange={(e) => setScopeAccount(Number(e.target.value))}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium"
              >
                <option value={0}>全部账号</option>
                {data.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                    {a.archived ? "（已停用）" : ""}
                  </option>
                ))}
              </select>
              <select
                aria-label="按时间范围筛选总览"
                value={range}
                onChange={(e) => setRange(e.target.value as RangeKey)}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium"
              >
                <option value="year">全年（1–12月）</option>
                <option value="h1">上半年（1–6月）</option>
                <option value="h2">下半年（7–12月）</option>
                <option value="last3">近3个有数据月</option>
                <option value="last6">近6个有数据月</option>
              </select>
              <span className="num hidden text-xs text-[var(--dim)] md:inline">
                已记 {derived.filledCount} 个月 · {activeAccounts.length} 个在用账号
              </span>
              <button
                type="button"
                onClick={openQuickEntry}
                className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] shadow-sm"
              >
                <Plus className="h-4 w-4" aria-hidden />
                快速录入 / 更新月度数据
              </button>
            </section>

            {missingBanner}

            <section
              aria-label="核心指标"
              className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6"
            >
              <KpiCard
                label="毛收入合计"
                value={fmtYuan(fTotals.gross)}
                sub={`${year}年${scopeName} · ${rangeLabel}`}
              />
              <KpiCard
                label="投流费用合计"
                value={fmtYuan(fTotals.spend)}
                sub="广告消耗总计"
              />
              <KpiCard
                label="直接净收入"
                value={fmtYuan(fTotals.net)}
                sub="毛收入 − 投流"
                valueColor={fTotals.net < 0 ? "#c0392b" : "var(--accent)"}
              />
              <KpiCard
                label="直接 / 综合 ROI"
                value={`${directRoi?.toFixed(2) ?? "—"} / ${combinedRoi?.toFixed(2) ?? "—"}`}
                sub={
                  scopeAccount === 0
                    ? "直接ROI / 含返点综合ROI"
                    : "返投流不分账号，综合=直接"
                }
                valueColor="var(--green)"
              />
              <KpiCard
                label="马登返投流"
                value={scopeAccount === 0 ? fmtYuan(fTotals.rebate) : "—"}
                sub={
                  scopeAccount === 0
                    ? `平均返点率 ${rebateRate == null ? "—" : `${rebateRate.toFixed(1)}%`}`
                    : "每月一笔，未按账号拆分"
                }
                valueColor="var(--green)"
              />
              <KpiCard
                label="实际总收入"
                value={fmtYuan(fTotals.actual)}
                sub={scopeAccount === 0 ? "净收入 + 返投流" : "该账号直接净收入"}
                valueColor="var(--accent)"
                highlight
              />
            </section>

            {data.records.length === 0 ? (
              <section className="panel border-dashed px-5 py-10 text-center">
                <p className="text-base font-semibold">{year} 年还没有记录</p>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-[var(--dim)]">
                  {activeAccounts.length === 0
                    ? "先新增或启用账号，再按月录入毛收入和投流费用，净收入、ROI 和实际收入会自动算好。"
                    : "点「快速录入」，把各账号的毛收入、投流费用和马登返投流填进去就行。"}
                </p>
                <button
                  type="button"
                  onClick={() =>
                    activeAccounts.length === 0
                      ? setSheet({ kind: "accounts" })
                      : setSheet({ kind: "month", year, month: derived.firstEmpty })
                  }
                  className="mt-5 rounded-lg bg-[var(--accent)] px-5 py-2.5 text-sm font-semibold text-[var(--on-accent)]"
                >
                  {activeAccounts.length === 0 ? "先新增账号" : "录入第一个月"}
                </button>
              </section>
            ) : (
              <Suspense
                fallback={
                  <div className="panel px-4 py-10 text-center text-sm text-[var(--dim)]">
                    图表加载中…
                  </div>
                }
              >
                <Charts
                  monthly={monthlyChart}
                  roi={roiChart}
                  rebate={rebateChart}
                  profit={profitChart}
                  accounts={roiAccounts.map((a) => ({
                    id: a.id,
                    name: a.name,
                    color: colorOf(a),
                  }))}
                  summary={accountSummary}
                  insights={insights}
                  profitSubtitle={
                    scopeAccount === 0
                      ? "直接净收入 vs 马登返投流（堆叠展示返点贡献）"
                      : `${scopeName}直接净收入（返投流不分账号，未计入）`
                  }
                />
              </Suspense>
            )}
            <p className="text-center text-xs leading-5 text-[var(--dim)]">
              净收入 = 毛收入 − 投流费用 · 直接 ROI = 毛收入 ÷ 投流费用 · 综合 ROI =
              （毛收入 + 返投流）÷ 投流费用 · 平均返点率 = 返投流 ÷ 投流费用 ·
              月度实际收入 = 当月各账号净收入之和 + 马登返投流
            </p>
          </>
        ) : null}

        {tab === "ledger" ? (
          <>
            <section className="panel flex flex-wrap items-center gap-2.5 px-4 py-3.5 sm:px-5">
              <div>
                <h2 className="text-[15px] font-bold leading-5">台账录入</h2>
                <p className="mt-0.5 text-xs text-[var(--dim)]">
                  {year} 年已记 {derived.filledCount} 个月 · {activeAccounts.length}{" "}
                  个在用账号
                  {data.accounts.length > activeAccounts.length
                    ? `（${data.accounts.length - activeAccounts.length} 个已停用）`
                    : ""}
                </p>
              </div>
              <div className="ml-auto flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setSheet({ kind: "accounts" })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-medium"
                >
                  <Users className="h-4 w-4" aria-hidden /> 账号管理
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setSheet({
                      kind: "record",
                      record: null,
                      presetMonth: derived.firstEmpty,
                    })
                  }
                  className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-medium"
                >
                  ＋ 记一条
                </button>
                <button
                  type="button"
                  onClick={openQuickEntry}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)]"
                >
                  <Plus className="h-4 w-4" aria-hidden />
                  录入本月（{currentMonth}月）
                </button>
              </div>
            </section>
            {missingBanner}
            <DetailSection
              year={year}
              months={derived.months}
              accounts={data.accounts}
              accountStats={derived.accountStats}
              totals={derived.totals}
              detailView={detailView}
              setDetailView={setDetailView}
              accountFilter={accountFilter}
              setAccountFilter={setAccountFilter}
              expandedOverride={expandedOverride}
              setExpandedOverride={setExpandedOverride}
              defaultExpanded={defaultExpanded}
              accountName={accountName}
              accountColor={accountColor}
              onOpenMonth={(month) => setSheet({ kind: "month", year, month })}
              onOpenRecord={(record, presetMonth) =>
                setSheet({ kind: "record", record, presetMonth })
              }
              onOpenRebate={(month) => setSheet({ kind: "rebate", month })}
              onDelete={setConfirmDelete}
            />
          </>
        ) : null}

        {tab === "history" ? (
          <HistorySection
            loading={yearly.isPending}
            error={Boolean(yearly.error)}
            years={yearly.data?.years ?? []}
            currentYear={year}
            onPickYear={(y) => {
              setYearSel(y);
              setTab("overview");
            }}
            onRetry={() => void yearly.refetch()}
          />
        ) : null}

        {tab === "tools" ? (
          <Suspense
            fallback={
              <div className="panel px-4 py-10 text-center text-sm text-[var(--dim)]">
                正在打开备份与工具…
              </div>
            }
          >
            <Tools
              year={year}
              onExportCsv={exportCsv}
              onExportExcel={exportExcel}
              onDataChanged={(message) => {
                invalidate();
                flash(message);
              }}
              flash={flash}
            />
          </Suspense>
        ) : null}
      </main>

      {sheet?.kind === "month" ? (
        <MonthForm
          key={`${sheet.year}-${sheet.month}`}
          initialYear={sheet.year}
          initialMonth={sheet.month}
          accounts={data.accounts}
          initialExisting={
            sheet.year === year
              ? (derived.months[sheet.month - 1]?.rows ?? [])
              : null
          }
          initialRebateCents={
            sheet.year === year
              ? (derived.rebateByMonth.get(sheet.month) ?? 0)
              : null
          }
          onClose={() => setSheet(null)}
          onSaved={(savedYear, savedMonth) => {
            setSheet(null);
            if (savedYear !== year) setYearSel(savedYear);
            invalidate();
            flash(`已保存 ${savedYear} 年 ${savedMonth} 月记录`);
          }}
        />
      ) : null}
      {sheet?.kind === "record" ? (
        <RecordForm
          key={sheet.record?.id ?? `new-${sheet.presetMonth}`}
          year={year}
          presetMonth={sheet.presetMonth}
          record={sheet.record}
          accounts={data.accounts}
          onClose={() => setSheet(null)}
          onSaved={(savedYear) => {
            setSheet(null);
            if (savedYear !== year) setYearSel(savedYear);
            invalidate();
            flash("已保存记录");
          }}
          onAccountAdded={invalidate}
        />
      ) : null}
      {sheet?.kind === "rebate" ? (
        <RebateForm
          key={`${year}-${sheet.month}`}
          year={year}
          month={sheet.month}
          rebateCents={derived.rebateByMonth.get(sheet.month) ?? 0}
          onClose={() => setSheet(null)}
          onSaved={() => {
            setSheet(null);
            invalidate();
            flash("已保存马登返投流");
          }}
        />
      ) : null}
      {sheet?.kind === "accounts" ? (
        <AccountsPanel
          accounts={data.accounts}
          onClose={() => setSheet(null)}
          onChanged={(text) => {
            invalidate();
            flash(text);
          }}
        />
      ) : null}

      {confirmDelete ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-4 sm:items-center">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label="删除这条记录"
            className="w-full max-w-sm rounded-3xl bg-[var(--surface)] p-5 pb-safe"
          >
            <p className="font-bold">删除这条记录？</p>
            <p className="num mt-2 text-sm leading-6 text-[var(--dim)]">
              {confirmDelete.year}年{confirmDelete.month}月「
              {accountName(confirmDelete.accountId)}」毛收入{" "}
              {fmtYuan(confirmDelete.grossCents)}、投流{" "}
              {fmtYuan(confirmDelete.spendCents)}
              。删掉后当月实际收入会重新计算，马登返投流不受影响；删除后几秒内可以撤销。
            </p>
            <div className="mt-5 flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                className="flex-1 rounded-full border border-[var(--border)] py-2.5 text-sm font-medium"
              >
                先不删
              </button>
              <button
                type="button"
                disabled={deleteMutation.isPending}
                onClick={() => deleteMutation.mutate(confirmDelete)}
                className="flex-1 rounded-full bg-[#c0392b] py-2.5 text-sm font-semibold text-white disabled:opacity-60"
              >
                {deleteMutation.isPending ? "删除中…" : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-0 bottom-0 z-[60] flex justify-center px-4 pb-safe-offset-4"
      >
        {notice ? (
          <p className="pointer-events-auto flex items-center gap-3 rounded-full bg-[#17201c] px-4 py-2.5 text-sm font-medium text-white shadow-lg">
            {notice}
            {undoRecord ? (
              <button
                type="button"
                disabled={undoMutation.isPending}
                onClick={() => undoMutation.mutate(undoRecord)}
                className="rounded-full bg-white/15 px-3 py-1 font-semibold text-[#7ee2c0] disabled:opacity-60"
              >
                {undoMutation.isPending ? "恢复中…" : "撤销删除"}
              </button>
            ) : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  valueColor,
  highlight = false,
}: {
  label: string;
  value: string;
  sub: string;
  valueColor?: string;
  highlight?: boolean;
}) {
  return (
    <div className={`panel px-4 py-4 ${highlight ? "panel-highlight" : ""}`}>
      <p className="truncate text-xs text-[var(--dim)]">{label}</p>
      <p
        className="num mt-1.5 truncate text-[22px] font-bold leading-7 tracking-tight"
        style={valueColor ? { color: valueColor } : undefined}
        title={value}
      >
        {value}
      </p>
      <p className="mt-1 truncate text-xs text-[var(--dim)]" title={sub}>
        {sub}
      </p>
    </div>
  );
}

function InsightCard({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  tone?: string;
}) {
  return (
    <div className="rounded-2xl border border-[var(--border)] bg-[var(--bg)]/50 px-4 py-3.5">
      <p className="text-xs text-[var(--dim)]">{label}</p>
      <p
        className="num mt-1 text-xl font-bold leading-6"
        style={tone ? { color: tone } : undefined}
      >
        {value}
      </p>
      <p className="num mt-0.5 text-xs text-[var(--dim)]">{sub}</p>
    </div>
  );
}

type MonthDerived = {
  month: number;
  rows: RecordRow[];
  gross: number;
  spend: number;
  net: number;
  rebate: number;
  actual: number;
  hasData: boolean;
  rebateShare: number | null;
};

function DetailSection(props: {
  year: number;
  months: MonthDerived[];
  accounts: Account[];
  accountStats: {
    account: Account;
    color: string;
    net: number;
    roi: number | null;
  }[];
  totals: { rebate: number; actual: number };
  detailView: "list" | "matrix";
  setDetailView: (v: "list" | "matrix") => void;
  accountFilter: number;
  setAccountFilter: (v: number) => void;
  expandedOverride: Record<number, boolean>;
  setExpandedOverride: (
    fn: (prev: Record<number, boolean>) => Record<number, boolean>,
  ) => void;
  defaultExpanded: Set<number>;
  accountName: (id: number) => string;
  accountColor: (id: number) => string;
  onOpenMonth: (month: number) => void;
  onOpenRecord: (record: RecordRow | null, presetMonth: number) => void;
  onOpenRebate: (month: number) => void;
  onDelete: (record: RecordRow) => void;
}) {
  const {
    year,
    months,
    accounts,
    accountStats,
    totals,
    detailView,
    setDetailView,
    accountFilter,
    setAccountFilter,
    expandedOverride,
    setExpandedOverride,
    defaultExpanded,
    accountName,
    accountColor,
    onOpenMonth,
    onOpenRecord,
    onOpenRebate,
    onDelete,
  } = props;
  const firstEmpty = months.find((m) => m.rows.length === 0)?.month ?? 12;
  return (
    <section>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold">{year} 年月度明细</h2>
        <div
          className="flex rounded-full border border-[var(--border)] bg-[var(--surface)] p-0.5 text-xs"
          role="group"
          aria-label="明细视图"
        >
          <button
            type="button"
            aria-pressed={detailView === "list"}
            onClick={() => setDetailView("list")}
            className={`rounded-full px-3 py-1.5 font-medium ${detailView === "list" ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--dim)]"}`}
          >
            列表
          </button>
          <button
            type="button"
            aria-pressed={detailView === "matrix"}
            onClick={() => setDetailView("matrix")}
            className={`rounded-full px-3 py-1.5 font-medium ${detailView === "matrix" ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--dim)]"}`}
          >
            矩阵对账
          </button>
        </div>
        {detailView === "list" ? (
          <select
            aria-label="按账号筛选明细"
            value={accountFilter}
            onChange={(e) => setAccountFilter(Number(e.target.value))}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
          >
            <option value={0}>全部账号</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                只看{a.name}
                {a.archived ? "（已停用）" : ""}
              </option>
            ))}
          </select>
        ) : null}
        <button
          type="button"
          onClick={() => onOpenRecord(null, firstEmpty)}
          className="ml-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-medium"
        >
          ＋ 记一条
        </button>
      </div>

      {detailView === "matrix" ? (
        <div className="panel mt-3 overflow-x-auto px-2 py-3">
          <table className="num w-full min-w-[560px] border-collapse text-right text-xs sm:text-sm">
            <caption className="px-2 pb-2 text-left text-xs text-[var(--dim)]">
              每格是该账号当月净收入（下方小字 ROI）；「—」表示没记，不按 0 算。
            </caption>
            <thead>
              <tr className="border-b border-[var(--border)] text-[var(--dim)]">
                <th scope="col" className="px-2 py-2 text-left font-medium">月份</th>
                {accounts.map((a) => (
                  <th key={a.id} scope="col" className="px-2 py-2 font-medium">
                    <span
                      className="mr-1 inline-block h-2 w-2 rounded-full align-middle"
                      style={{ background: colorOf(a) }}
                      aria-hidden
                    />
                    {a.name}
                  </th>
                ))}
                <th scope="col" className="px-2 py-2 font-medium">返投流</th>
                <th scope="col" className="px-2 py-2 font-medium">实际收入</th>
              </tr>
            </thead>
            <tbody>
              {months.map((m) => (
                <tr key={m.month} className="border-b border-[var(--border)]/60">
                  <th scope="row" className="px-2 py-2 text-left font-semibold">
                    {m.month}月
                  </th>
                  {accounts.map((a) => {
                    const row = m.rows.find((r) => r.accountId === a.id);
                    if (!row)
                      return (
                        <td key={a.id} className="px-2 py-2 text-[var(--dim)]">
                          —
                        </td>
                      );
                    const net = row.grossCents - row.spendCents;
                    const roi = roiOf(row.grossCents, row.spendCents);
                    return (
                      <td key={a.id} className="px-2 py-2">
                        <span
                          className="font-medium"
                          style={{ color: net < 0 ? "#c0392b" : undefined }}
                        >
                          {fmtYuan(net)}
                        </span>
                        <span
                          className="block text-[11px]"
                          style={{ color: roiStyle(roi).fg }}
                        >
                          ROI {roi?.toFixed(2) ?? "—"}
                        </span>
                      </td>
                    );
                  })}
                  <td className="px-2 py-2">
                    {m.hasData ? fmtYuan(m.rebate) : "—"}
                  </td>
                  <td className="px-2 py-2 font-semibold">
                    {m.hasData ? fmtYuan(m.actual) : "—"}
                  </td>
                </tr>
              ))}
              <tr className="font-bold">
                <th scope="row" className="px-2 py-2 text-left">合计</th>
                {accountStats.map((s) => (
                  <td key={s.account.id} className="px-2 py-2">
                    {fmtYuan(s.net)}
                    <span
                      className="block text-[11px] font-medium"
                      style={{ color: roiStyle(s.roi).fg }}
                    >
                      ROI {s.roi?.toFixed(2) ?? "—"}
                    </span>
                  </td>
                ))}
                <td className="px-2 py-2">{fmtYuan(totals.rebate)}</td>
                <td className="px-2 py-2">{fmtYuan(totals.actual)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          {[...months].reverse().map((m) => {
            const visibleRows =
              accountFilter === 0
                ? m.rows
                : m.rows.filter((r) => r.accountId === accountFilter);
            if (accountFilter !== 0 && visibleRows.length === 0) return null;
            if (m.rows.length === 0 && m.rebate === 0) {
              return (
                <div
                  key={m.month}
                  className="panel flex items-center gap-3 border-dashed px-4 py-3.5"
                >
                  <span className="num font-semibold">{m.month}月</span>
                  <span className="text-sm text-[var(--dim)]">还没记</span>
                  <button
                    type="button"
                    aria-label={`录入${m.month}月`}
                    onClick={() => onOpenMonth(m.month)}
                    className="ml-auto rounded-lg bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--on-accent)]"
                  >
                    录入{m.month}月
                  </button>
                </div>
              );
            }
            const expanded =
              expandedOverride[m.month] ?? defaultExpanded.has(m.month);
            return (
              <article key={m.month} className="panel px-4 py-4 sm:px-5">
                <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={`${expanded ? "收起" : "展开"}${m.month}月明细`}
                    onClick={() =>
                      setExpandedOverride((prev) => ({
                        ...prev,
                        [m.month]: !expanded,
                      }))
                    }
                    className="num text-lg font-bold"
                  >
                    {m.month}月{" "}
                    <span aria-hidden className="text-sm text-[var(--dim)]">
                      {expanded ? "▾" : "▸"}
                    </span>
                  </button>
                  <span className="num text-sm">
                    实际收入{" "}
                    <strong className="text-base">{fmtYuan(m.actual)}</strong>
                  </span>
                  <RoiPill roi={roiOf(m.gross, m.spend)} />
                  <span className="num text-xs text-[var(--dim)]">
                    净 {fmtYuan(m.net)} ＋ 返投流 {fmtYuan(m.rebate)}
                  </span>
                  {m.rebateShare != null ? (
                    <span
                      className="num rounded-full px-2 py-0.5 text-xs font-semibold"
                      style={
                        m.rebateShare >= 50
                          ? { background: "#fbe3de", color: "#a02c1c" }
                          : m.rebateShare >= 30
                            ? { background: "#fbeecd", color: "#8a5a08" }
                            : { background: "#e8ecf1", color: "#66736c" }
                      }
                    >
                      返投流占实际 {m.rebateShare.toFixed(0)}%
                    </span>
                  ) : null}
                  <span className="ml-auto flex gap-1">
                    <button
                      type="button"
                      aria-label={`补录或修改${m.month}月`}
                      onClick={() => onOpenMonth(m.month)}
                      className="rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--accent)]"
                    >
                      补录/修改本月
                    </button>
                    <button
                      type="button"
                      aria-label={`改${m.month}月马登返投流`}
                      onClick={() => onOpenRebate(m.month)}
                      className="rounded-lg px-3 py-1.5 text-sm font-medium text-[#e07b1f]"
                    >
                      改返投流
                    </button>
                  </span>
                </header>
                {expanded ? (
                  <ul className="mt-3 divide-y divide-[var(--border)]">
                    {visibleRows.map((r) => {
                      const net = r.grossCents - r.spendCents;
                      return (
                        <li key={r.id} className="py-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className="h-2.5 w-2.5 rounded-full"
                              style={{ background: accountColor(r.accountId) }}
                              aria-hidden
                            />
                            <span className="font-medium">
                              {accountName(r.accountId)}
                            </span>
                            <RoiPill roi={roiOf(r.grossCents, r.spendCents)} />
                            <span className="ml-auto flex gap-1">
                              <button
                                type="button"
                                aria-label={`编辑${m.month}月${accountName(r.accountId)}`}
                                onClick={() => onOpenRecord(r, m.month)}
                                className="rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--accent)]"
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                aria-label={`删除${m.month}月${accountName(r.accountId)}`}
                                onClick={() => onDelete(r)}
                                className="rounded-lg px-3 py-1.5 text-sm font-medium text-[#c0392b]"
                              >
                                删除
                              </button>
                            </span>
                          </div>
                          <dl className="num mt-1.5 grid grid-cols-3 gap-2 pl-5 text-sm">
                            <div>
                              <dt className="text-xs text-[var(--dim)]">毛收入</dt>
                              <dd>{fmtYuan(r.grossCents)}</dd>
                            </div>
                            <div>
                              <dt className="text-xs text-[var(--dim)]">投流费用</dt>
                              <dd>{fmtYuan(r.spendCents)}</dd>
                            </div>
                            <div>
                              <dt className="text-xs text-[var(--dim)]">净收入</dt>
                              <dd
                                className="font-semibold"
                                style={{ color: net < 0 ? "#c0392b" : undefined }}
                              >
                                {fmtYuan(net)}
                              </dd>
                            </div>
                          </dl>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function HistorySection({
  loading,
  error,
  years,
  currentYear,
  onPickYear,
  onRetry,
}: {
  loading: boolean;
  error: boolean;
  years: {
    year: number;
    months: number;
    grossCents: number;
    spendCents: number;
    netCents: number;
    rebateCents: number;
    actualCents: number;
  }[];
  currentYear: number;
  onPickYear: (year: number) => void;
  onRetry: () => void;
}) {
  const grand = years.reduce(
    (acc, y) => ({
      gross: acc.gross + y.grossCents,
      spend: acc.spend + y.spendCents,
      net: acc.net + y.netCents,
      rebate: acc.rebate + y.rebateCents,
      actual: acc.actual + y.actualCents,
    }),
    { gross: 0, spend: 0, net: 0, rebate: 0, actual: 0 },
  );
  const maxActual = Math.max(1, ...years.map((y) => Math.abs(y.actualCents)));
  return (
    <>
      <section className="panel px-4 py-5 sm:px-6">
        <h2 className="text-base font-bold">历年收益</h2>
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
          跨年度汇总全部账号；点任意年份卡片可跳到该年总览看板
        </p>
        {loading ? (
          <p className="mt-4 text-sm text-[var(--dim)]">正在汇总历年数据…</p>
        ) : error ? (
          <div className="mt-4">
            <p className="text-sm">历年数据没读出来，请重试。</p>
            <button
              type="button"
              onClick={onRetry}
              className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)]"
            >
              重新加载
            </button>
          </div>
        ) : years.length === 0 ? (
          <p className="mt-4 text-sm text-[var(--dim)]">
            还没有任何年份的数据，先到台账录入记第一笔。
          </p>
        ) : (
          <>
            <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              <KpiCard label="历年毛收入" value={fmtYuan(grand.gross)} sub={`${years.length} 个年份`} />
              <KpiCard label="历年投流" value={fmtYuan(grand.spend)} sub="广告消耗总计" />
              <KpiCard
                label="历年直接净收入"
                value={fmtYuan(grand.net)}
                sub="毛收入 − 投流"
                valueColor="var(--accent)"
              />
              <KpiCard
                label="直接 / 综合 ROI"
                value={`${roiOf(grand.gross, grand.spend)?.toFixed(2) ?? "—"} / ${grand.spend > 0 ? ((grand.gross + grand.rebate) / grand.spend).toFixed(2) : "—"}`}
                sub="直接ROI / 含返点综合ROI"
                valueColor="var(--green)"
              />
              <KpiCard
                label="历年马登返投流"
                value={fmtYuan(grand.rebate)}
                sub={`平均返点率 ${grand.spend > 0 ? ((grand.rebate / grand.spend) * 100).toFixed(1) : "—"}%`}
                valueColor="var(--green)"
              />
              <KpiCard
                label="历年实际总收入"
                value={fmtYuan(grand.actual)}
                sub="净收入 + 返投流"
                valueColor="var(--accent)"
                highlight
              />
            </div>
            <div className="mt-4 space-y-3">
              {years.map((y) => {
                const direct = roiOf(y.grossCents, y.spendCents);
                const combined =
                  y.spendCents > 0
                    ? (y.grossCents + y.rebateCents) / y.spendCents
                    : null;
                return (
                  <button
                    key={y.year}
                    type="button"
                    aria-label={`查看${y.year}年总览`}
                    onClick={() => onPickYear(y.year)}
                    className="block w-full rounded-2xl border border-[var(--border)] px-4 py-4 text-left"
                  >
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <span className="num text-lg font-bold">{y.year} 年</span>
                      {y.year === currentYear ? (
                        <span className="rounded-full bg-[var(--purple-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--accent)]">
                          当前查看
                        </span>
                      ) : null}
                      <span className="text-xs text-[var(--dim)]">
                        记了 {y.months} 个月
                      </span>
                      <span className="num ml-auto text-sm">
                        实际收入{" "}
                        <strong className="text-lg text-[var(--accent)]">
                          {fmtYuan(y.actualCents)}
                        </strong>
                      </span>
                    </div>
                    <div
                      className="mt-2.5 h-2 overflow-hidden rounded-full bg-[var(--border)]"
                      role="img"
                      aria-label={`${y.year}年实际收入占历年最高年份的 ${Math.round((Math.abs(y.actualCents) / maxActual) * 100)}%`}
                    >
                      <div
                        className="h-full rounded-full bg-[var(--accent)]"
                        style={{
                          width: `${Math.min(100, (Math.abs(y.actualCents) / maxActual) * 100)}%`,
                        }}
                      />
                    </div>
                    <dl className="num mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-3 lg:grid-cols-6">
                      <HistoryStat label="毛收入" value={fmtYuan(y.grossCents)} />
                      <HistoryStat label="投流费用" value={fmtYuan(y.spendCents)} />
                      <HistoryStat label="直接净收入" value={fmtYuan(y.netCents)} />
                      <HistoryStat label="马登返投流" value={fmtYuan(y.rebateCents)} />
                      <HistoryStat
                        label="直接 ROI"
                        value={direct?.toFixed(2) ?? "—"}
                        color={roiStyle(direct).fg}
                      />
                      <HistoryStat
                        label="综合 ROI"
                        value={combined?.toFixed(2) ?? "—"}
                        color="var(--green)"
                      />
                    </dl>
                  </button>
                );
              })}
            </div>
            {years.length === 1 ? (
              <p className="mt-3 text-xs leading-5 text-[var(--dim)]">
                现在只有一年的数据；跨年录入后，这里会自动按年对比。
              </p>
            ) : null}
          </>
        )}
      </section>
    </>
  );
}

function HistoryStat({
  label,
  value,
  color,
}: {
  label: string;
  value: string;
  color?: string;
}) {
  return (
    <div>
      <dt className="text-xs text-[var(--dim)]">{label}</dt>
      <dd className="font-semibold" style={color ? { color } : undefined}>
        {value}
      </dd>
    </div>
  );
}

function SheetShell({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>(
      "input, select, textarea, button:not([aria-label='关闭'])",
    );
    (first ?? panel)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previouslyFocused?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="panel max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-3xl p-5 pb-safe outline-none sm:rounded-3xl"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-bold">{title}</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] text-lg leading-none"
          >
            ×
          </button>
        </div>
        <div className="mt-4">{children}</div>
      </div>
    </div>
  );
}

const inputCls =
  "num w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-base outline-none focus:border-[var(--accent)]";
const labelCls = "mb-1 block text-xs font-medium text-[var(--dim)]";

function OverwriteConfirm({
  changes,
  pending,
  onCancel,
  onConfirm,
}: {
  changes: string[];
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      role="alertdialog"
      aria-label="确认覆盖已有数据"
      className="mt-4 rounded-2xl border border-[#e8c87a] bg-[#fdf6e0] px-4 py-3 text-sm text-[#7a5a08]"
    >
      <p className="font-bold">保存会覆盖已有数据，请核对：</p>
      <ul className="num mt-2 list-disc space-y-1 pl-5 leading-6">
        {changes.map((change) => (
          <li key={change}>{change}</li>
        ))}
      </ul>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="flex-1 rounded-full border border-[#d9bd7a] bg-white/60 py-2 font-medium"
        >
          返回修改
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={onConfirm}
          className="flex-1 rounded-full bg-[#b3402e] py-2 font-semibold text-white disabled:opacity-60"
        >
          {pending ? "保存中…" : "确认覆盖保存"}
        </button>
      </div>
    </div>
  );
}

function MonthForm({
  initialYear,
  initialMonth,
  accounts: initialAccounts,
  initialExisting,
  initialRebateCents,
  onClose,
  onSaved,
}: {
  initialYear: number;
  initialMonth: number;
  accounts: Account[];
  initialExisting: RecordRow[] | null;
  initialRebateCents: number | null;
  onClose: () => void;
  onSaved: (year: number, month: number) => void;
}) {
  const [year, setYear] = useState(initialYear);
  const [month, setMonth] = useState(initialMonth);
  const [entries, setEntries] = useState<
    Record<number, { gross: string; spend: string }>
  >(() =>
    Object.fromEntries(
      initialAccounts.map((a) => {
        const row = initialExisting?.find((r) => r.accountId === a.id);
        return [
          a.id,
          {
            gross: row ? String(row.grossCents / 100) : "",
            spend: row ? String(row.spendCents / 100) : "",
          },
        ];
      }),
    ),
  );
  const [rebate, setRebate] = useState(
    initialRebateCents ? String(initialRebateCents / 100) : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [pendingChanges, setPendingChanges] = useState<string[] | null>(null);
  const syncedKey = useRef(
    initialExisting != null ? `${initialYear}-${initialMonth}` : "",
  );

  // 切换年/月时读取目标年数据并回填已有记录，避免静默覆盖。
  const yearData = useQuery({
    queryKey: ["dashboard", year],
    queryFn: () => api.getDashboard({ year }),
  });
  const accounts = yearData.data?.accounts ?? initialAccounts;
  const existingRows = useMemo(
    () =>
      yearData.data && yearData.data.year === year
        ? yearData.data.records.filter((r) => r.month === month)
        : initialExisting != null &&
            year === initialYear &&
            month === initialMonth
          ? initialExisting
          : [],
    [yearData.data, year, month, initialExisting, initialYear, initialMonth],
  );
  const existingRebateCents =
    yearData.data && yearData.data.year === year
      ? (yearData.data.rebates.find((r) => r.month === month)?.amountCents ?? 0)
      : year === initialYear && month === initialMonth
        ? (initialRebateCents ?? 0)
        : 0;
  const loadingTarget =
    syncedKey.current !== `${year}-${month}` &&
    (!yearData.data || yearData.data.year !== year);

  useEffect(() => {
    const key = `${year}-${month}`;
    if (syncedKey.current === key) return;
    if (!yearData.data || yearData.data.year !== year) return;
    const rows = yearData.data.records.filter((r) => r.month === month);
    setEntries(
      Object.fromEntries(
        yearData.data.accounts.map((a) => {
          const row = rows.find((r) => r.accountId === a.id);
          return [
            a.id,
            {
              gross: row ? String(row.grossCents / 100) : "",
              spend: row ? String(row.spendCents / 100) : "",
            },
          ];
        }),
      ),
    );
    const cents =
      yearData.data.rebates.find((r) => r.month === month)?.amountCents ?? 0;
    setRebate(cents ? String(cents / 100) : "");
    setPendingChanges(null);
    setError(null);
    syncedKey.current = key;
  }, [year, month, yearData.data]);

  // 在用账号 + 本月已有记录的停用账号（停用账号不新增录入，但已有记录可改）。
  const formAccounts = accounts.filter(
    (a) => !a.archived || existingRows.some((r) => r.accountId === a.id),
  );

  const save = useMutation({
    mutationFn: (payload: {
      entries: { accountId: number; grossYuan: number; spendYuan: number }[];
      rebateYuan: number;
    }) =>
      api.saveMonth({
        year,
        month,
        rebateYuan: payload.rebateYuan,
        entries: payload.entries,
      }),
    onSuccess: () => onSaved(year, month),
    onError: (e) =>
      setError(e instanceof Error ? e.message : "保存失败，请重试"),
  });

  const buildPayload = () => {
    const filled: { accountId: number; grossYuan: number; spendYuan: number }[] =
      [];
    const changes: string[] = [];
    for (const account of formAccounts) {
      const entry = entries[account.id] ?? { gross: "", spend: "" };
      const gross = parseAmount(entry.gross);
      const spend = parseAmount(entry.spend);
      const existing = existingRows.find((r) => r.accountId === account.id);
      if (gross == null && spend == null) {
        if (existing) {
          changes.push(
            `「${account.name}」已清空：本次不修改，保留原记录（毛 ${fmtYuan(existing.grossCents)}、投流 ${fmtYuan(existing.spendCents)}）；要删除请在明细里删`,
          );
        }
        continue;
      }
      if (gross == null || spend == null) {
        setError(`「${account.name}」毛收入和投流费用要一起填（没有就填 0）`);
        return null;
      }
      if (Number.isNaN(gross) || Number.isNaN(spend)) {
        setError(`「${account.name}」金额请填不小于 0 的数字`);
        return null;
      }
      filled.push({ accountId: account.id, grossYuan: gross, spendYuan: spend });
      if (
        existing &&
        (Math.round(gross * 100) !== existing.grossCents ||
          Math.round(spend * 100) !== existing.spendCents)
      ) {
        changes.push(
          `「${account.name}」毛收入 ${fmtYuan(existing.grossCents)} → ${fmtYuan(Math.round(gross * 100))}，投流 ${fmtYuan(existing.spendCents)} → ${fmtYuan(Math.round(spend * 100))}`,
        );
      }
    }
    const rebateYuan = parseAmount(rebate) ?? 0;
    if (Number.isNaN(rebateYuan)) {
      setError("马登返投流请填不小于 0 的数字");
      return null;
    }
    if (Math.round(rebateYuan * 100) !== existingRebateCents) {
      changes.push(
        `马登返投流 ${fmtYuan(existingRebateCents)} → ${fmtYuan(Math.round(rebateYuan * 100))}${rebate.trim() === "" ? "（清空即改为 0）" : ""}`,
      );
    }
    if (filled.length === 0 && rebate.trim() === "") {
      setError("至少填一个账号，或填马登返投流");
      return null;
    }
    return { payload: { entries: filled, rebateYuan }, changes };
  };

  const submit = (confirmed: boolean) => {
    if (loadingTarget) {
      setError("正在读取该月已有记录，稍等一下再保存");
      return;
    }
    const built = buildPayload();
    if (!built) return;
    const overwrites = built.changes.filter(
      (c) => !c.includes("本次不修改"),
    );
    if (!confirmed && overwrites.length > 0) {
      setPendingChanges(built.changes);
      setError(null);
      return;
    }
    setError(null);
    setPendingChanges(null);
    save.mutate(built.payload);
  };

  const preview = useMemo(() => {
    let net = 0;
    let any = false;
    for (const account of formAccounts) {
      const entry = entries[account.id];
      const gross = parseAmount(entry?.gross ?? "");
      const spend = parseAmount(entry?.spend ?? "");
      if (
        gross != null &&
        spend != null &&
        !Number.isNaN(gross) &&
        !Number.isNaN(spend)
      ) {
        net += (gross - spend) * 100;
        any = true;
      }
    }
    const rebateYuan = parseAmount(rebate);
    return any || rebateYuan != null
      ? net + (rebateYuan && !Number.isNaN(rebateYuan) ? rebateYuan * 100 : 0)
      : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, rebate, accounts, existingRows]);

  return (
    <SheetShell title="录入本月" onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="month-form-year" className={labelCls}>
            年份（可补录往年）
          </label>
          <input
            id="month-form-year"
            aria-label="年份"
            {...FIELDS.saveMonth.year}
            type="text"
            inputMode="numeric"
            value={year}
            onChange={(e) => {
              const next = Number(
                e.target.value.replace(/[０-９]/g, (c) =>
                  String(c.charCodeAt(0) - 0xff10),
                ),
              );
              if (Number.isFinite(next)) setYear(next);
            }}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="month-form-month" className={labelCls}>
            月份
          </label>
          <select
            id="month-form-month"
            aria-label="月份"
            value={month}
            onChange={(e) => setMonth(Number(e.target.value))}
            className={inputCls}
          >
            {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
              <option key={m} value={m}>
                {m}月
              </option>
            ))}
          </select>
        </div>
      </div>
      {loadingTarget ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          正在读取 {year} 年 {month} 月已有记录…
        </p>
      ) : existingRows.length > 0 || existingRebateCents > 0 ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          {year} 年 {month} 月已有记录，已回填到下面；改动保存前会先列出旧值 → 新值确认。
        </p>
      ) : null}

      <div className="mt-4 space-y-4">
        {formAccounts.map((account) => {
          const entry = entries[account.id] ?? { gross: "", spend: "" };
          const gross = parseAmount(entry.gross);
          const spend = parseAmount(entry.spend);
          const roi =
            gross != null && spend != null && spend > 0 ? gross / spend : null;
          return (
            <fieldset
              key={account.id}
              className="rounded-2xl border border-[var(--border)] p-3"
            >
              <legend className="flex items-center gap-2 px-1 text-sm font-semibold">
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ background: colorOf(account) }}
                  aria-hidden
                />
                {account.name}
                {account.archived ? (
                  <span className="text-xs font-normal text-[var(--dim)]">
                    已停用（仅改已有记录）
                  </span>
                ) : null}
                {roi != null && !Number.isNaN(roi) ? <RoiPill roi={roi} /> : null}
              </legend>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor={`gross-${account.id}`} className={labelCls}>
                    毛收入（元）
                  </label>
                  <input
                    id={`gross-${account.id}`}
                    aria-label={`${account.name}毛收入`}
                    {...FIELDS.saveRecord.grossYuan}
                    type="text"
                    inputMode="decimal"
                    placeholder="不记就留空"
                    value={entry.gross}
                    onChange={(e) =>
                      setEntries((prev) => ({
                        ...prev,
                        [account.id]: { ...entry, gross: e.target.value },
                      }))
                    }
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor={`spend-${account.id}`} className={labelCls}>
                    投流费用（元）
                  </label>
                  <input
                    id={`spend-${account.id}`}
                    aria-label={`${account.name}投流费用`}
                    {...FIELDS.saveRecord.spendYuan}
                    type="text"
                    inputMode="decimal"
                    placeholder="不记就留空"
                    value={entry.spend}
                    onChange={(e) =>
                      setEntries((prev) => ({
                        ...prev,
                        [account.id]: { ...entry, spend: e.target.value },
                      }))
                    }
                    className={inputCls}
                  />
                </div>
              </div>
            </fieldset>
          );
        })}
        {formAccounts.length === 0 ? (
          <p className="text-sm text-[var(--dim)]">
            没有在用账号，先到「账号管理」新增或启用账号。
          </p>
        ) : null}
      </div>

      <div className="mt-4">
        <label htmlFor="month-form-rebate" className={labelCls}>
          本月马登返投流（元，每月一笔）
        </label>
        <input
          id="month-form-rebate"
          aria-label="本月马登返投流"
          {...FIELDS.saveMonth.rebateYuan}
          type="text"
          inputMode="decimal"
          placeholder="没有就留空或填 0"
          value={rebate}
          onChange={(e) => setRebate(e.target.value)}
          className={inputCls}
        />
        <p className="mt-1.5 text-xs leading-5 text-[var(--dim)]">
          清空某个账号的金额 = 本次不修改该账号（不删除原记录）；返投流清空 = 改为
          0。金额可直接粘贴带逗号的数字，如 12,997。
        </p>
      </div>

      {preview != null ? (
        <p className="num mt-4 rounded-2xl bg-[var(--bg)] px-3 py-2.5 text-sm">
          本月实际收入预计 <strong>{fmtYuan(preview)}</strong>
          <span className="text-[var(--dim)]">（各账号净收入之和＋返投流）</span>
        </p>
      ) : null}
      {pendingChanges ? (
        <OverwriteConfirm
          changes={pendingChanges}
          pending={save.isPending}
          onCancel={() => setPendingChanges(null)}
          onConfirm={() => submit(true)}
        />
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-sm font-medium text-[#c0392b]">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        disabled={save.isPending || loadingTarget}
        onClick={() => submit(false)}
        className="mt-5 w-full rounded-full bg-[var(--accent)] py-3 text-base font-semibold text-[var(--on-accent)] disabled:opacity-60"
      >
        {save.isPending ? "保存中…" : `保存 ${year} 年 ${month} 月`}
      </button>
    </SheetShell>
  );
}

function RecordForm({
  year: initialYear,
  presetMonth,
  record,
  accounts: initialAccounts,
  onClose,
  onSaved,
  onAccountAdded,
}: {
  year: number;
  presetMonth: number;
  record: RecordRow | null;
  accounts: Account[];
  onClose: () => void;
  onSaved: (year: number) => void;
  onAccountAdded: () => void;
}) {
  const [year, setYear] = useState(record?.year ?? initialYear);
  const [month, setMonth] = useState(record?.month ?? presetMonth);
  const [accountId, setAccountId] = useState<number>(
    record?.accountId ??
      initialAccounts.find((a) => !a.archived)?.id ??
      initialAccounts[0]?.id ??
      0,
  );
  const [gross, setGross] = useState(
    record ? String(record.grossCents / 100) : "",
  );
  const [spend, setSpend] = useState(
    record ? String(record.spendCents / 100) : "",
  );
  const [rebate, setRebate] = useState("");
  const [newAccount, setNewAccount] = useState("");
  const [showNewAccount, setShowNewAccount] = useState(
    initialAccounts.length === 0,
  );
  const [error, setError] = useState<string | null>(null);
  const [pendingChanges, setPendingChanges] = useState<string[] | null>(null);
  const syncedCombo = useRef(
    `${record?.year ?? initialYear}-${record?.month ?? presetMonth}-${record?.accountId ?? accountId}`,
  );
  const syncedRebateKey = useRef("");

  const yearData = useQuery({
    queryKey: ["dashboard", year],
    queryFn: () => api.getDashboard({ year }),
  });
  const accounts = yearData.data?.accounts ?? initialAccounts;
  const targetExisting =
    yearData.data && yearData.data.year === year
      ? (yearData.data.records.find(
          (r) => r.month === month && r.accountId === accountId,
        ) ?? null)
      : null;
  const existingRebateCents =
    yearData.data && yearData.data.year === year
      ? (yearData.data.rebates.find((r) => r.month === month)?.amountCents ?? 0)
      : 0;
  const clash =
    record != null && targetExisting != null && targetExisting.id !== record.id;
  const loadingTarget =
    !yearData.data || yearData.data.year !== year;

  // 切换年/月/账号时回填目标已有记录与该月返投流。
  useEffect(() => {
    if (!yearData.data || yearData.data.year !== year) return;
    const combo = `${year}-${month}-${accountId}`;
    if (syncedCombo.current !== combo) {
      const existing = yearData.data.records.find(
        (r) => r.month === month && r.accountId === accountId,
      );
      setGross(existing ? String(existing.grossCents / 100) : "");
      setSpend(existing ? String(existing.spendCents / 100) : "");
      setPendingChanges(null);
      syncedCombo.current = combo;
    }
    const rebateKey = `${year}-${month}`;
    if (syncedRebateKey.current !== rebateKey) {
      const cents =
        yearData.data.rebates.find((r) => r.month === month)?.amountCents ?? 0;
      setRebate(cents ? String(cents / 100) : "");
      syncedRebateKey.current = rebateKey;
    }
  }, [year, month, accountId, yearData.data]);

  const addAccount = useMutation({
    mutationFn: (name: string) => api.addAccount({ name }),
    onSuccess: (res) => {
      syncedCombo.current = `${year}-${month}-${res.id}`;
      setAccountId(res.id);
      setNewAccount("");
      setShowNewAccount(false);
      setError(null);
      onAccountAdded();
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "新增账号失败，请重试"),
  });

  const save = useMutation({
    mutationFn: (payload: {
      grossYuan: number;
      spendYuan: number;
      rebateYuan: number;
    }) =>
      api.saveRecord({
        id: record?.id ?? null,
        year,
        month,
        accountId,
        grossYuan: payload.grossYuan,
        spendYuan: payload.spendYuan,
        rebateYuan: payload.rebateYuan,
      }),
    onSuccess: () => onSaved(year),
    onError: (e) =>
      setError(e instanceof Error ? e.message : "保存失败，请重试"),
  });

  const submit = (confirmed: boolean) => {
    if (!accountId) {
      setError("请先选择或新增账号");
      return;
    }
    if (loadingTarget) {
      setError("正在读取该月已有记录，稍等一下再保存");
      return;
    }
    if (clash) {
      setError(
        `${year}年${month}月这个账号已经有一条记录了，请直接编辑那一条`,
      );
      return;
    }
    const grossYuan = parseAmount(gross);
    const spendYuan = parseAmount(spend);
    const rebateYuan = parseAmount(rebate) ?? 0;
    if (grossYuan == null || spendYuan == null) {
      setError("毛收入和投流费用都要填（没有就填 0）");
      return;
    }
    if ([grossYuan, spendYuan, rebateYuan].some((n) => Number.isNaN(n))) {
      setError("金额请填不小于 0 的数字");
      return;
    }
    const changes: string[] = [];
    const accountName =
      accounts.find((a) => a.id === accountId)?.name ?? "该账号";
    if (
      record == null &&
      targetExisting &&
      (Math.round(grossYuan * 100) !== targetExisting.grossCents ||
        Math.round(spendYuan * 100) !== targetExisting.spendCents)
    ) {
      changes.push(
        `${year}年${month}月「${accountName}」毛收入 ${fmtYuan(targetExisting.grossCents)} → ${fmtYuan(Math.round(grossYuan * 100))}，投流 ${fmtYuan(targetExisting.spendCents)} → ${fmtYuan(Math.round(spendYuan * 100))}`,
      );
    }
    if (Math.round(rebateYuan * 100) !== existingRebateCents) {
      changes.push(
        `${year}年${month}月马登返投流 ${fmtYuan(existingRebateCents)} → ${fmtYuan(Math.round(rebateYuan * 100))}${rebate.trim() === "" ? "（清空即改为 0）" : ""}`,
      );
    }
    if (!confirmed && changes.length > 0) {
      setPendingChanges(changes);
      setError(null);
      return;
    }
    setError(null);
    setPendingChanges(null);
    save.mutate({ grossYuan, spendYuan, rebateYuan });
  };

  const grossNum = parseAmount(gross);
  const spendNum = parseAmount(spend);
  const roi =
    grossNum != null && spendNum != null && spendNum > 0
      ? grossNum / spendNum
      : null;
  const selectableAccounts = accounts.filter(
    (a) => !a.archived || a.id === record?.accountId,
  );

  return (
    <SheetShell title={record ? "编辑记录" : "记一条"} onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="record-year" className={labelCls}>
            年份（可补录往年）
          </label>
          <input
            id="record-year"
            aria-label="年份"
            {...FIELDS.saveRecord.year}
            type="text"
            inputMode="numeric"
            value={year}
            onChange={(e) => {
              const next = Number(
                e.target.value.replace(/[０-９]/g, (c) =>
                  String(c.charCodeAt(0) - 0xff10),
                ),
              );
              if (Number.isFinite(next)) setYear(next);
            }}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="record-month" className={labelCls}>
            月份
          </label>
          <select
            id="record-month"
            aria-label="月份"
            value={month}
            onChange={(e) => setMonth(Number(e.target.value))}
            className={inputCls}
          >
            {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
              <option key={m} value={m}>
                {m}月
              </option>
            ))}
          </select>
        </div>
      </div>
      {loadingTarget ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          正在读取 {year} 年已有记录…
        </p>
      ) : clash ? (
        <p role="alert" className="mt-3 text-sm font-medium text-[#c0392b]">
          {year}年{month}月这个账号已经有一条记录了（毛{" "}
          {fmtYuan(targetExisting?.grossCents ?? 0)}、投流{" "}
          {fmtYuan(targetExisting?.spendCents ?? 0)}），请直接编辑那一条，不能把这条挪过去覆盖。
        </p>
      ) : record == null && targetExisting ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          {year}年{month}月这个账号已有记录，已回填；改动保存前会先确认覆盖。
        </p>
      ) : null}

      <div className="mt-4">
        <label htmlFor="record-account" className={labelCls}>
          账号
        </label>
        <div className="flex gap-2">
          <select
            id="record-account"
            aria-label="账号"
            value={accountId}
            onChange={(e) => setAccountId(Number(e.target.value))}
            className={inputCls}
          >
            {selectableAccounts.length === 0 ? (
              <option value={0}>暂无在用账号</option>
            ) : null}
            {selectableAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.archived ? "（已停用）" : ""}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setShowNewAccount((v) => !v)}
            className="shrink-0 rounded-2xl border border-[var(--border)] px-3 text-sm font-medium"
          >
            新增账号
          </button>
        </div>
        {showNewAccount ? (
          <div className="mt-2 flex gap-2">
            <input
              aria-label="新账号名称"
              {...FIELDS.addAccount.name}
              placeholder="新账号名称"
              value={newAccount}
              onChange={(e) => setNewAccount(e.target.value)}
              className={inputCls}
            />
            <button
              type="button"
              disabled={addAccount.isPending}
              onClick={() => {
                if (!newAccount.trim()) {
                  setError("新账号名称不能为空");
                  return;
                }
                addAccount.mutate(newAccount.trim());
              }}
              className="shrink-0 rounded-2xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
            >
              添加
            </button>
          </div>
        ) : null}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="record-gross" className={labelCls}>
            毛收入（元）
          </label>
          <input
            id="record-gross"
            aria-label="毛收入"
            {...FIELDS.saveRecord.grossYuan}
            type="text"
            inputMode="decimal"
            value={gross}
            onChange={(e) => setGross(e.target.value)}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="record-spend" className={labelCls}>
            投流费用（元）
          </label>
          <input
            id="record-spend"
            aria-label="投流费用"
            {...FIELDS.saveRecord.spendYuan}
            type="text"
            inputMode="decimal"
            value={spend}
            onChange={(e) => setSpend(e.target.value)}
            className={inputCls}
          />
        </div>
      </div>
      <div className="mt-4">
        <label htmlFor="record-rebate" className={labelCls}>
          该月马登返投流（元，每月一笔，不是每个账号一笔；清空即改为 0）
        </label>
        <input
          id="record-rebate"
          aria-label="该月马登返投流"
          {...FIELDS.saveRecord.rebateYuan}
          type="text"
          inputMode="decimal"
          placeholder="没有就留空或填 0"
          value={rebate}
          onChange={(e) => setRebate(e.target.value)}
          className={inputCls}
        />
      </div>

      {grossNum != null &&
      spendNum != null &&
      !Number.isNaN(grossNum) &&
      !Number.isNaN(spendNum) ? (
        <p className="num mt-4 flex flex-wrap items-center gap-2 rounded-2xl bg-[var(--bg)] px-3 py-2.5 text-sm">
          净收入 <strong>{fmtYuan((grossNum - spendNum) * 100)}</strong>
          <RoiPill roi={roi} showLabel />
        </p>
      ) : null}
      {pendingChanges ? (
        <OverwriteConfirm
          changes={pendingChanges}
          pending={save.isPending}
          onCancel={() => setPendingChanges(null)}
          onConfirm={() => submit(true)}
        />
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-sm font-medium text-[#c0392b]">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        disabled={save.isPending || loadingTarget || clash}
        onClick={() => submit(false)}
        className="mt-5 w-full rounded-full bg-[var(--accent)] py-3 text-base font-semibold text-[var(--on-accent)] disabled:opacity-60"
      >
        {save.isPending ? "保存中…" : "保存记录"}
      </button>
    </SheetShell>
  );
}

function RebateForm({
  year,
  month,
  rebateCents,
  onClose,
  onSaved,
}: {
  year: number;
  month: number;
  rebateCents: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [rebate, setRebate] = useState(
    rebateCents ? String(rebateCents / 100) : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [pendingChanges, setPendingChanges] = useState<string[] | null>(null);
  const save = useMutation({
    mutationFn: (rebateYuan: number) =>
      api.saveMonth({ year, month, rebateYuan, entries: [] }),
    onSuccess: onSaved,
    onError: (e) =>
      setError(e instanceof Error ? e.message : "保存失败，请重试"),
  });
  const submit = (confirmed: boolean) => {
    const value = parseAmount(rebate) ?? 0;
    if (Number.isNaN(value)) {
      setError("请填不小于 0 的数字");
      return;
    }
    if (!confirmed && Math.round(value * 100) !== rebateCents && rebateCents > 0) {
      setPendingChanges([
        `${year}年${month}月马登返投流 ${fmtYuan(rebateCents)} → ${fmtYuan(Math.round(value * 100))}${rebate.trim() === "" ? "（清空即改为 0）" : ""}`,
      ]);
      setError(null);
      return;
    }
    setError(null);
    setPendingChanges(null);
    save.mutate(value);
  };
  return (
    <SheetShell title={`${year} 年 ${month} 月马登返投流`} onClose={onClose}>
      <label htmlFor="rebate-amount" className={labelCls}>
        金额（元）
      </label>
      <input
        id="rebate-amount"
        aria-label="马登返投流金额"
        {...FIELDS.saveMonth.rebateYuan}
        type="text"
        inputMode="decimal"
        placeholder="没有就填 0"
        value={rebate}
        onChange={(e) => setRebate(e.target.value)}
        className={inputCls}
      />
      <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
        每月一笔，计入当月实际收入：实际收入 = 各账号净收入之和 ＋ 马登返投流。清空保存即改为
        0。
      </p>
      {pendingChanges ? (
        <OverwriteConfirm
          changes={pendingChanges}
          pending={save.isPending}
          onCancel={() => setPendingChanges(null)}
          onConfirm={() => submit(true)}
        />
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-sm font-medium text-[#c0392b]">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        disabled={save.isPending}
        onClick={() => submit(false)}
        className="mt-5 w-full rounded-full bg-[var(--accent)] py-3 text-base font-semibold text-[var(--on-accent)] disabled:opacity-60"
      >
        {save.isPending ? "保存中…" : "保存返投流"}
      </button>
    </SheetShell>
  );
}

function AccountsPanel({
  accounts,
  onClose,
  onChanged,
}: {
  accounts: Account[];
  onClose: () => void;
  onChanged: (text: string) => void;
}) {
  const [newName, setNewName] = useState("");
  const [renames, setRenames] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<Account | null>(null);

  const add = useMutation({
    mutationFn: (name: string) => api.addAccount({ name }),
    onSuccess: (res) => {
      setNewName("");
      setError(null);
      onChanged(`已新增账号「${res.name}」`);
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "新增账号失败，请重试"),
  });
  const rename = useMutation({
    mutationFn: (args: { id: number; name: string }) =>
      api.renameAccount(args),
    onSuccess: (_res, args) => {
      setError(null);
      onChanged(`账号已改名为「${args.name}」`);
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "改名失败，请重试"),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteAccount({ id }),
    onSuccess: () => {
      setConfirmRemove(null);
      setError(null);
      onChanged("已删除账号");
    },
    onError: (e) => {
      setConfirmRemove(null);
      setError(e instanceof Error ? e.message : "删除账号失败，请重试");
    },
  });
  const archive = useMutation({
    mutationFn: (args: { id: number; archived: boolean; name: string }) =>
      api.setAccountArchived({ id: args.id, archived: args.archived }),
    onSuccess: (_res, args) => {
      setError(null);
      onChanged(
        args.archived
          ? `已停用「${args.name}」，不再出现在录入表单`
          : `已启用「${args.name}」`,
      );
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "操作失败，请重试"),
  });
  const move = useMutation({
    mutationFn: (args: { id: number; direction: "up" | "down" }) =>
      api.moveAccount(args),
    onSuccess: () => {
      setError(null);
      onChanged("已调整账号顺序");
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "排序失败，请重试"),
  });

  return (
    <SheetShell title="账号管理" onClose={onClose}>
      <div className="flex gap-2">
        <input
          aria-label="新账号名称"
          {...FIELDS.addAccount.name}
          placeholder="新账号名称"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          className={inputCls}
        />
        <button
          type="button"
          disabled={add.isPending}
          onClick={() => {
            if (!newName.trim()) {
              setError("新账号名称不能为空");
              return;
            }
            add.mutate(newName.trim());
          }}
          className="shrink-0 rounded-2xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
        >
          新增账号
        </button>
      </div>

      <ul className="mt-5 space-y-3">
        {accounts.map((account, index) => (
          <li
            key={account.id}
            className={`rounded-2xl border border-[var(--border)] p-3 ${account.archived ? "opacity-70" : ""}`}
          >
            <div className="flex items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: colorOf(account) }}
                aria-hidden
              />
              <label
                htmlFor={`account-name-${account.id}`}
                className="text-xs font-medium text-[var(--dim)]"
              >
                账号名称{account.archived ? "（已停用）" : ""}
              </label>
              <span className="ml-auto flex gap-1">
                <button
                  type="button"
                  aria-label={`上移账号${account.name}`}
                  disabled={index === 0 || move.isPending}
                  onClick={() => move.mutate({ id: account.id, direction: "up" })}
                  className="rounded-full border border-[var(--border)] px-3 py-1 text-sm disabled:opacity-40"
                >
                  ↑ 上移
                </button>
                <button
                  type="button"
                  aria-label={`下移账号${account.name}`}
                  disabled={index === accounts.length - 1 || move.isPending}
                  onClick={() =>
                    move.mutate({ id: account.id, direction: "down" })
                  }
                  className="rounded-full border border-[var(--border)] px-3 py-1 text-sm disabled:opacity-40"
                >
                  ↓ 下移
                </button>
              </span>
            </div>
            <input
              id={`account-name-${account.id}`}
              aria-label={`${account.name}的新名称`}
              {...FIELDS.renameAccount.name}
              value={renames[account.id] ?? account.name}
              onChange={(e) =>
                setRenames((prev) => ({ ...prev, [account.id]: e.target.value }))
              }
              className={`${inputCls} mt-1.5`}
            />
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                aria-label={`保存${account.name}的新名称`}
                disabled={rename.isPending}
                onClick={() => {
                  const name = (renames[account.id] ?? account.name).trim();
                  if (!name) {
                    setError("账号名称不能为空");
                    return;
                  }
                  rename.mutate({ id: account.id, name });
                }}
                className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
              >
                保存改名
              </button>
              <button
                type="button"
                aria-label={`${account.archived ? "启用" : "停用"}账号${account.name}`}
                disabled={archive.isPending}
                onClick={() =>
                  archive.mutate({
                    id: account.id,
                    archived: !account.archived,
                    name: account.name,
                  })
                }
                className="rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-medium disabled:opacity-60"
              >
                {account.archived ? "启用账号" : "停用归档"}
              </button>
              <button
                type="button"
                aria-label={`删除账号${account.name}`}
                disabled={remove.isPending}
                onClick={() => setConfirmRemove(account)}
                className="rounded-full px-4 py-1.5 text-sm font-medium text-[#c0392b] disabled:opacity-60"
              >
                删除账号
              </button>
            </div>
          </li>
        ))}
      </ul>
      {accounts.length === 0 ? (
        <p className="mt-4 text-sm text-[var(--dim)]">
          还没有账号，先在上面新增一个。
        </p>
      ) : (
        <p className="mt-4 text-xs leading-5 text-[var(--dim)]">
          有收支记录的账号不能直接删除，以免账目丢失；不想再记的账号用「停用归档」，历史记录和统计都保留，只是不再出现在录入表单。改名、排序不影响已有记录，颜色跟着账号走。
        </p>
      )}
      {error ? (
        <p role="alert" className="mt-3 text-sm font-medium text-[#c0392b]">
          {error}
        </p>
      ) : null}

      {confirmRemove ? (
        <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/45 p-4 sm:items-center">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label="删除这个账号"
            className="w-full max-w-sm rounded-3xl bg-[var(--surface)] p-5 pb-safe"
          >
            <p className="font-bold">删除账号「{confirmRemove.name}」？</p>
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
              只有没有任何收支记录的账号才能删除；如果这个账号还有记录，删除会被拦下，可以改用「停用归档」。
            </p>
            <div className="mt-5 flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmRemove(null)}
                className="flex-1 rounded-full border border-[var(--border)] py-2.5 text-sm font-medium"
              >
                先不删
              </button>
              <button
                type="button"
                disabled={remove.isPending}
                onClick={() => remove.mutate(confirmRemove.id)}
                className="flex-1 rounded-full bg-[#c0392b] py-2.5 text-sm font-semibold text-white disabled:opacity-60"
              >
                {remove.isPending ? "删除中…" : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </SheetShell>
  );
}
