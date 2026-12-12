import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { AdminMcpState, McpLimits } from "../api/types";
import { useConfirm } from "../components/Modal";
import { useToast } from "../components/Toast";
import { useI18n } from "../i18n";
import { bytes, relative } from "../lib/format";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function McpSettingsCard() {
  const { t, locale } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["admin", "mcp"], queryFn: api.adminMcp, refetchInterval: 30_000 });
  const [form, setForm] = useState<McpLimits | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data && !form) setForm(data.settings);
  }, [data, form]);

  if (!data || !form) return <div className="skeleton" style={{ height: 220 }} />;

  const dirty = !same(form, data.settings);
  const valid =
    Number.isInteger(form.requestsPerMinute) &&
    form.requestsPerMinute >= 1 &&
    form.requestsPerMinute <= 600 &&
    Number.isInteger(form.requestsPerHour) &&
    form.requestsPerHour >= 1 &&
    form.requestsPerHour <= 10000 &&
    Number.isInteger(form.requestsPerDay) &&
    form.requestsPerDay >= 1 &&
    form.requestsPerDay <= 50000 &&
    Number.isFinite(form.maxBytesPerDayMb) &&
    form.maxBytesPerDayMb >= 1 &&
    form.maxBytesPerDayMb <= 1000 &&
    Number.isInteger(form.maxConcurrentPerUser) &&
    form.maxConcurrentPerUser >= 1 &&
    form.maxConcurrentPerUser <= 20 &&
    Number.isInteger(form.globalRequestsPerMinute) &&
    form.globalRequestsPerMinute >= 1 &&
    form.globalRequestsPerMinute <= 5000 &&
    Number.isInteger(form.globalMaxConcurrent) &&
    form.globalMaxConcurrent >= 1 &&
    form.globalMaxConcurrent <= 100 &&
    Number.isInteger(form.ipRequestsPerMinute) &&
    form.ipRequestsPerMinute >= 1 &&
    form.ipRequestsPerMinute <= 1000;

  const applied = async (next: AdminMcpState, msg: string) => {
    qc.setQueryData(["admin", "mcp"], next);
    setForm(next.settings);
    toast.show(msg);
  };

  const save = async () => {
    setBusy(true);
    try {
      await applied(await api.adminSaveMcp(form), t("common.saved"));
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    const ok = await confirm({ title: t("model.resetTitle"), body: t("mcp.resetBody"), confirmLabel: t("model.reset") });
    if (!ok) return;
    try {
      await applied(await api.adminResetMcp(), t("model.resetDone"));
    } catch (e) {
      toast.error(e);
    }
  };

  const intInput = (
    id: string,
    label: string,
    value: number,
    min: number,
    max: number,
    onChange: (n: number) => void,
  ) => (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input mono"
        type="number"
        min={min}
        max={max}
        step={1}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => onChange(e.target.value === "" ? Number.NaN : Math.round(Number(e.target.value)))}
      />
    </div>
  );

  return (
    <section className="card system-card admin-mcp">
      <h3 className="system-h">
        <Bot /> {t("mcp.adminTitle")}
      </h3>
      <p className="muted storage-lede">{t("mcp.adminLede")}</p>

      <div className="admin-mcp-stats">
        <div className="admin-mcp-stat">
          <span className="faint">{t("mcp.statRequests")}</span>
          <strong className="mono">{data.stats.requests.toLocaleString()}</strong>
        </div>
        <div className="admin-mcp-stat">
          <span className="faint">{t("mcp.statLimited")}</span>
          <strong className="mono">{data.stats.rateLimited.toLocaleString()}</strong>
        </div>
        <div className="admin-mcp-stat">
          <span className="faint">{t("mcp.statBytes")}</span>
          <strong className="mono">{bytes(data.stats.bytesOut)}</strong>
        </div>
        <div className="admin-mcp-stat">
          <span className="faint">{t("mcp.statTokens")}</span>
          <strong className="mono">{data.stats.activeTokens.toLocaleString()}</strong>
        </div>
      </div>

      <div className="admin-mcp-form">
        <label className="switch">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          <span className="switch-track" />
          <span className="switch-label">{t("mcp.adminEnabled")}</span>
        </label>

        <div className="admin-mcp-grid">
          {intInput("mcp-rpm", t("mcp.rpm"), form.requestsPerMinute, 1, 600, (n) => setForm({ ...form, requestsPerMinute: n }))}
          {intInput("mcp-rph", t("mcp.rph"), form.requestsPerHour, 1, 10000, (n) => setForm({ ...form, requestsPerHour: n }))}
          {intInput("mcp-rpd", t("mcp.rpd"), form.requestsPerDay, 1, 50000, (n) => setForm({ ...form, requestsPerDay: n }))}
          <div className="field">
            <label htmlFor="mcp-mb">{t("mcp.maxMbDay")}</label>
            <input
              id="mcp-mb"
              className="input mono"
              type="number"
              min={1}
              max={1000}
              step="any"
              value={Number.isFinite(form.maxBytesPerDayMb) ? form.maxBytesPerDayMb : ""}
              onChange={(e) => setForm({ ...form, maxBytesPerDayMb: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
            />
          </div>
          {intInput("mcp-uconc", t("mcp.userConc"), form.maxConcurrentPerUser, 1, 20, (n) => setForm({ ...form, maxConcurrentPerUser: n }))}
          {intInput("mcp-grpm", t("mcp.globalRpm"), form.globalRequestsPerMinute, 1, 5000, (n) => setForm({ ...form, globalRequestsPerMinute: n }))}
          {intInput("mcp-gconc", t("mcp.globalConc"), form.globalMaxConcurrent, 1, 100, (n) => setForm({ ...form, globalMaxConcurrent: n }))}
          {intInput("mcp-iprpm", t("mcp.ipRpm"), form.ipRequestsPerMinute, 1, 1000, (n) => setForm({ ...form, ipRequestsPerMinute: n }))}
        </div>
      </div>

      {data.stats.topUsers.length > 0 && (
        <div className="admin-mcp-top">
          <div className="smallcaps faint">{t("mcp.topUsers")}</div>
          <div className="table-wrap" tabIndex={0}>
            <table className="table">
              <thead>
                <tr>
                  <th>{t("auth.displayName")}</th>
                  <th style={{ textAlign: "right" }}>{t("mcp.statRequests")}</th>
                  <th style={{ textAlign: "right" }}>{t("mcp.statLimited")}</th>
                  <th style={{ textAlign: "right" }}>{t("mcp.statBytes")}</th>
                </tr>
              </thead>
              <tbody>
                {data.stats.topUsers.map((u) => (
                  <tr key={u.userId}>
                    <td>
                      {u.displayName} <span className="faint mono">@{u.username}</span>
                    </td>
                    <td className="mono" style={{ textAlign: "right" }}>
                      {u.requests.toLocaleString()}
                    </td>
                    <td className="mono" style={{ textAlign: "right" }}>
                      {u.rateLimited.toLocaleString()}
                    </td>
                    <td className="mono" style={{ textAlign: "right" }}>
                      {bytes(u.bytesOut)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="model-actions">
        <button className="btn btn-primary" onClick={save} disabled={busy || !dirty || !valid}>
          {busy && <span className="spinner" />} {t("common.save")}
        </button>
        {dirty && (
          <button className="btn btn-ghost" onClick={() => setForm(data.settings)}>
            {t("model.discard")}
          </button>
        )}
        <span className="faint model-saved">
          {data.meta.saved
            ? t("model.savedBy", { who: data.meta.updatedBy ?? "–", when: data.meta.updatedAt ? relative(data.meta.updatedAt, t, locale) : "" })
            : t("model.usingEnv")}
        </span>
        {data.meta.saved && (
          <button className="btn btn-sm btn-ghost" onClick={reset}>
            <RotateCcw /> {t("model.reset")}
          </button>
        )}
      </div>
    </section>
  );
}
