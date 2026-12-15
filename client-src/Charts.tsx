import { useState, type ReactNode } from "react";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export type MonthlyPoint = {
  label: string;
  毛收入: number | null;
  投流费用: number | null;
  实际收入: number | null;
  累计实际收入: number | null;
};
export type RoiPoint = Record<string, number | string | null> & {
  label: string;
};
export type RebatePoint = { label: string; 返投流占比: number | null };
export type ProfitPoint = {
  label: string;
  直接净收入: number | null;
  马登返投流: number | null;
};

const PURPLE = "#6d5df6";
const GREEN = "#07976a";
const GRAY_BAR = "#c3ccd6";
const ORANGE = "#e07b1f";

const fmtYuan = (cents: number) => {
  const yuan = cents / 100;
  const text = yuan.toLocaleString("zh-CN", {
    minimumFractionDigits: Number.isInteger(yuan) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `¥${text}`;
};
const fmtAxis = (yuan: number) =>
  Math.abs(yuan) >= 10000
    ? `${Math.round(yuan / 1000) / 10}万`
    : `${Math.round(yuan).toLocaleString("zh-CN")}`;

const axisTick = { fontSize: 11, fill: "#7a8494" };
const tooltipStyle = {
  borderRadius: 12,
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: "var(--text)",
  fontSize: 12,
  boxShadow: "0 10px 28px -14px rgba(16,24,40,.35)",
};
const legendStyle = { fontSize: 12, paddingTop: 6 };

function ChartCard({
  title,
  subtitle,
  action,
  children,
  className = "",
}: {
  title: string;
  subtitle: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel px-4 py-5 sm:px-5 ${className}`}>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0">
          <h2 className="text-[15px] font-bold leading-5">{title}</h2>
          <p className="mt-1 text-xs leading-5 text-[var(--dim)]">{subtitle}</p>
        </div>
        {action ? <div className="ml-auto shrink-0">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

export default function Charts({
  monthly,
  roi,
  rebate,
  profit,
  accounts,
  summary,
  insights,
  profitSubtitle,
}: {
  monthly: MonthlyPoint[];
  roi: RoiPoint[];
  rebate: RebatePoint[];
  profit: ProfitPoint[];
  accounts: { id: number; name: string; color: string }[];
  summary: ReactNode;
  insights: ReactNode;
  profitSubtitle: string;
}) {
  const [roiFocus, setRoiFocus] = useState(false);
  const tooltipMoney = (value: unknown, name: unknown) => [
    value == null ? "—" : fmtYuan(Number(value) * 100),
    String(name),
  ];

  return (
    <>
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          title="月度毛收入、投流与实际收入趋势"
          subtitle="未录入数据的月份自动留空，避免折线骤降误导；虚线为累计实际收入（右轴）"
        >
          <div className="mt-3 h-64 w-full sm:h-72">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={monthly}
                margin={{ top: 8, right: 2, bottom: 0, left: 0 }}
                barCategoryGap="26%"
              >
                <CartesianGrid
                  stroke="#94a3b8"
                  strokeOpacity={0.18}
                  vertical={false}
                />
                <XAxis
                  dataKey="label"
                  tick={axisTick}
                  interval={0}
                  tickLine={false}
                  axisLine={false}
                />
                <YAxis
                  yAxisId="month"
                  width={44}
                  tick={axisTick}
                  tickLine={false}
                  axisLine={false}
                  domain={["auto", "auto"]}
                  tickFormatter={(v: number) => fmtAxis(v)}
                />
                <YAxis
                  yAxisId="cumulative"
                  orientation="right"
                  width={44}
                  tick={axisTick}
                  tickLine={false}
                  axisLine={false}
                  domain={["auto", "auto"]}
                  tickFormatter={(v: number) => fmtAxis(v)}
                />
                <Tooltip formatter={tooltipMoney} contentStyle={tooltipStyle} />
                <Legend
                  wrapperStyle={legendStyle}
                  iconType="rect"
                  iconSize={10}
                />
                <ReferenceLine
                  yAxisId="month"
                  y={0}
                  stroke="#94a3b8"
                  strokeOpacity={0.55}
                />
                <Bar
                  yAxisId="month"
                  dataKey="毛收入"
                  fill={PURPLE}
                  radius={[5, 5, 0, 0]}
                  maxBarSize={24}
                  isAnimationActive={false}
                />
                <Bar
                  yAxisId="month"
                  dataKey="投流费用"
                  fill={GRAY_BAR}
                  radius={[5, 5, 0, 0]}
                  maxBarSize={24}
                  isAnimationActive={false}
                />
                <Line
                  yAxisId="month"
                  type="monotone"
                  dataKey="实际收入"
                  stroke={GREEN}
                  strokeWidth={2.5}
                  dot={{ r: 3, fill: GREEN, strokeWidth: 0 }}
                  connectNulls={false}
                  isAnimationActive={false}
                />
                <Line
                  yAxisId="cumulative"
                  type="monotone"
                  dataKey="累计实际收入"
                  stroke="#8a94a6"
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  dot={false}
                  connectNulls={false}
                  isAnimationActive={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <ChartCard
          title="分账号 ROI 月度走势"
          subtitle="红色虚线为保本线（ROI = 1.00），低于该线需依赖返点盈利；没记录的月份断开"
          action={
            <div
              className="flex rounded-full border border-[var(--border)] p-0.5 text-xs"
              role="group"
              aria-label="ROI 图纵轴范围"
            >
              <button
                type="button"
                aria-pressed={!roiFocus}
                onClick={() => setRoiFocus(false)}
                className={`rounded-full px-3 py-1.5 font-medium ${!roiFocus ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--dim)]"}`}
              >
                全部范围
              </button>
              <button
                type="button"
                aria-pressed={roiFocus}
                onClick={() => setRoiFocus(true)}
                className={`rounded-full px-3 py-1.5 font-medium ${roiFocus ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--dim)]"}`}
              >
                聚焦 0.8–2.0
              </button>
            </div>
          }
        >
          <div className="mt-3 h-64 w-full sm:h-72">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart
                data={roi}
                margin={{ top: 8, right: 10, bottom: 0, left: 0 }}
              >
                <CartesianGrid
                  stroke="#94a3b8"
                  strokeOpacity={0.18}
                  vertical={false}
                />
                <XAxis
                  dataKey="label"
                  tick={axisTick}
                  interval={0}
                  tickLine={false}
                  axisLine={false}
                />
                <YAxis
                  width={34}
                  tick={axisTick}
                  tickLine={false}
                  axisLine={false}
                  domain={roiFocus ? [0.8, 2.0] : [0, "auto"]}
                  allowDataOverflow={roiFocus}
                  tickFormatter={(v: number) => v.toFixed(1)}
                />
                <Tooltip
                  formatter={(value: unknown, name: unknown) => [
                    value == null ? "—" : Number(value).toFixed(2),
                    String(name),
                  ]}
                  contentStyle={tooltipStyle}
                />
                <Legend
                  wrapperStyle={legendStyle}
                  iconType="rect"
                  iconSize={10}
                />
                <ReferenceLine
                  y={1.5}
                  stroke={GREEN}
                  strokeOpacity={0.55}
                  strokeDasharray="5 4"
                  label={{
                    value: "1.5 健康",
                    fontSize: 10,
                    fill: GREEN,
                    position: "insideTopRight",
                  }}
                />
                <ReferenceLine
                  y={1}
                  stroke="#e5484d"
                  strokeDasharray="6 4"
                  label={{
                    value: "保本线 1.0",
                    fontSize: 10,
                    fill: "#e5484d",
                    position: "insideBottomRight",
                  }}
                />
                {accounts.map((account) => (
                  <Line
                    key={account.id}
                    type="monotone"
                    dataKey={account.name}
                    stroke={account.color}
                    strokeWidth={2.5}
                    dot={{ r: 3, fill: account.color, strokeWidth: 0 }}
                    connectNulls={false}
                    isAnimationActive={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-5">
        <ChartCard
          title="实际收入利润结构拆解"
          subtitle={profitSubtitle}
          className="xl:col-span-2"
        >
          <div className="mt-3 h-64 w-full sm:h-72">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={profit}
                margin={{ top: 8, right: 6, bottom: 0, left: 0 }}
                barCategoryGap="30%"
              >
                <CartesianGrid
                  stroke="#94a3b8"
                  strokeOpacity={0.18}
                  vertical={false}
                />
                <XAxis
                  dataKey="label"
                  tick={axisTick}
                  interval={0}
                  tickLine={false}
                  axisLine={false}
                />
                <YAxis
                  width={44}
                  tick={axisTick}
                  tickLine={false}
                  axisLine={false}
                  domain={["auto", "auto"]}
                  tickFormatter={(v: number) => fmtAxis(v)}
                />
                <Tooltip formatter={tooltipMoney} contentStyle={tooltipStyle} />
                <Legend
                  wrapperStyle={legendStyle}
                  iconType="rect"
                  iconSize={10}
                />
                <ReferenceLine y={0} stroke="#94a3b8" strokeOpacity={0.55} />
                <Bar
                  dataKey="直接净收入"
                  stackId="profit"
                  fill={PURPLE}
                  maxBarSize={30}
                  isAnimationActive={false}
                />
                <Bar
                  dataKey="马登返投流"
                  stackId="profit"
                  fill="#10b981"
                  radius={[5, 5, 0, 0]}
                  maxBarSize={30}
                  isAnimationActive={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>
        <div className="xl:col-span-3">{summary}</div>
      </div>

      <div className="grid gap-4 xl:grid-cols-5">
        <ChartCard
          title="返投流依赖度"
          subtitle="每月马登返投流占当月实际收入的比例（全账号口径）；超过 50% 说明实际收入主要靠返点撑着"
          className="xl:col-span-2"
        >
          <div className="mt-3 h-52 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart
                data={rebate}
                margin={{ top: 8, right: 10, bottom: 0, left: 0 }}
              >
                <CartesianGrid
                  stroke="#94a3b8"
                  strokeOpacity={0.18}
                  vertical={false}
                />
                <XAxis
                  dataKey="label"
                  tick={axisTick}
                  interval={0}
                  tickLine={false}
                  axisLine={false}
                />
                <YAxis
                  width={40}
                  tick={axisTick}
                  tickLine={false}
                  axisLine={false}
                  domain={[0, "auto"]}
                  tickFormatter={(v: number) => `${Math.round(v)}%`}
                />
                <Tooltip
                  formatter={(value: unknown) => [
                    value == null ? "—" : `${Number(value).toFixed(0)}%`,
                    "返投流占实际收入",
                  ]}
                  contentStyle={tooltipStyle}
                />
                <ReferenceLine
                  y={50}
                  stroke="#e5484d"
                  strokeDasharray="6 4"
                  label={{
                    value: "50%",
                    fontSize: 10,
                    fill: "#e5484d",
                    position: "insideTopRight",
                  }}
                />
                <Line
                  type="monotone"
                  dataKey="返投流占比"
                  stroke={ORANGE}
                  strokeWidth={2.5}
                  dot={{ r: 3, fill: ORANGE, strokeWidth: 0 }}
                  connectNulls={false}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>
        <div className="xl:col-span-3">{insights}</div>
      </div>
    </>
  );
}
