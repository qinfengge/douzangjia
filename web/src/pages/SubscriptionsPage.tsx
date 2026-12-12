import { ArrowClockwise, Clock, Plus, Rss, SlidersHorizontal } from "@phosphor-icons/react";
import { useEffect, useState, type FormEvent } from "react";

import { addSubscriptions, fetchSubscriptions, saveSubscription, scanSubscription, unsubscribe, type SubscriptionRow, type SyncRule } from "../app/api";
import { useAppData } from "../app/appDataContext";
import { routeHref } from "../app/router";
import { t } from "../i18n/t";
import { formatDateTime } from "../lib/format";
import { Avatar, EmptyState, ErrorState, PageHeader, Spinner, Switch } from "../ui/primitives";

const defaults: SyncRule = { enabled: true, archiveNewItems: true, scanIntervalSeconds: 21600, mediaType: "all", since: null, maxItems: null, priority: 100 };
const media = { all: t("全部类型"), video: t("视频"), gallery: t("图集") };
const states: Record<string, string> = { queued: t("排队中"), discovering: t("扫描中"), running: t("下载中"), paused: t("已暂停"), completed: t("已完成"), failed: t("失败"), cancelled: t("已取消") };
const day = (time: number) => new Date((time + 28800) * 1000).toISOString().slice(0, 10);

function RuleForm({ row, busy, close, submit }: {
  row?: SubscriptionRow; busy: boolean; close: () => void; submit: (profiles: string[], rule: SyncRule) => void;
}) {
  const initial = row ?? defaults;
  const [scope, setScope] = useState(initial.since ? "date" : initial.maxItems ? "limit" : "all");
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const profiles = String(form.get("profiles") ?? "").trim().split(/\s+/);
    const selectedDay = String(form.get("since") ?? "");
    let since: number | null = null;
    if (scope === "new") since = Math.floor(Date.now() / 1000);
    if (scope === "date") {
      since = initial.since && day(initial.since) === selectedDay
        ? initial.since : Date.parse(selectedDay + "T00:00:00+08:00") / 1000;
    }
    submit(profiles, {
      enabled: initial.enabled, scanIntervalSeconds: Number(form.get("interval")) * 60,
      maxItems: scope === "limit" ? Number(form.get("limit")) : null, since,
      priority: Number(form.get("priority")), archiveNewItems: form.has("download"),
      mediaType: form.get("media") as SyncRule["mediaType"],
    });
  }
  return <form className="nas-form" onSubmit={save}>
    {!row && <label>{t("博主主页链接或 sec_uid，每行一个，最多 100 个")}
      <textarea required name="profiles" rows={3} placeholder="https://www.douyin.com/user/…" autoFocus />
    </label>}
    <div className="nas-fields">
      <label>{t("间隔（分钟）")}<input required type="number" min={15} max={43200} name="interval" defaultValue={initial.scanIntervalSeconds / 60} /></label>
      <label>{t("同步范围")}<select value={scope} onChange={e => setScope(e.target.value)}>
        <option value="all">{t("全部作品")}</option><option value="new">{t("从现在起")}</option>
        <option value="date">{t("指定日期起")}</option><option value="limit">{t("每次最多 N 条")}</option>
      </select></label>
      {scope === "limit" && <label>{t("每次上限")}<input required name="limit" type="number" min={1} max={100000} defaultValue={initial.maxItems ?? 30} /></label>}
      {scope === "date" && <label>{t("起始日（北京时间）")}<input type="date" required name="since" min="1970-01-01" defaultValue={initial.since ? day(initial.since) : ""} /></label>}
      <label>{t("作品类型")}<select name="media" defaultValue={initial.mediaType}>{Object.entries(media).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <label>{t("优先级")}<select name="priority" defaultValue={initial.priority}><option value={150}>{t("高")}</option><option value={100}>{t("普通")}</option><option value={50}>{t("低")}</option></select></label>
    </div>
    <div className="nas-actions">
      <label><input name="download" type="checkbox" defaultChecked={initial.archiveNewItems} /> {t("自动下载到 NAS")}</label>
      <span className="toolbar-spacer" />
      <button type="button" className="btn btn-ghost btn-sm" onClick={close}>{t("取消")}</button>
      <button className="btn btn-primary btn-sm" disabled={busy}>{row ? t("保存规则") : t("添加订阅")}</button>
    </div>
  </form>;
}

export function SubscriptionsPage() {
  const { toast } = useAppData();
  const [items, setItems] = useState<SubscriptionRow[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [version, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: number;
    async function load() {
      try {
        const data = await fetchSubscriptions();
        if (!active) return;
        setItems(data.items);
        setError(false);
        const working = data.items.some(row => ["queued", "running", "discovering"].includes(row.history[0]?.status));
        timer = window.setTimeout(load, working ? 4000 : 30000);
      } catch {
        if (active) setError(true);
      }
    }
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [version]);

  async function act(operation: () => Promise<unknown>, message: string) {
    setBusy(true);
    try {
      const result = await operation();
      toast(result && typeof result === "object" && "added" in result ? t("新增 {n} 个订阅，已跳过重复项", { n: Number(result.added) }) : message);
      setEditing(null);
      refresh(v => v + 1);
    } catch (e) {
      toast(e instanceof Error ? e.message : t("操作失败"));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <PageHeader title={t("订阅管理")} subtitle={t("按博主设置检查间隔和收录范围。全量同步也会遵守所选规则。")}
      actions={<button className="btn btn-primary" onClick={() => setEditing("add")}><Plus size={16} weight="bold" />{t("添加博主")}</button>} />
    {editing === "add" && <section className="panel nas-add"><RuleForm busy={busy} close={() => setEditing(null)} submit={(profiles, rule) => void act(() => addSubscriptions(profiles, rule), t("已添加"))} /></section>}
    {error ? <ErrorState onRetry={() => refresh(v => v + 1)} /> : !items ? <Spinner /> : !items.length ? (
      editing === null && <EmptyState icon={<Rss size={40} />} title={t("还没有订阅")} body={t("添加博主主页链接，或在博主详情中开启自动收录。")} />
    ) : <section className="panel nas-list">
      <div className="panel-head"><h2>{t("全部订阅")} · {items.length}</h2><p>{t("已启用 {n} 个", { n: items.filter(x => x.enabled).length })}</p></div>
      {items.map(row => {
        const id = row.creatorId;
        const latest = row.history[0];
        const active = ["queued", "discovering", "running", "paused"].includes(latest?.status);
        return <article className="nas-entry" key={id}>
          <div className="nas-line">
            <a className="nas-person" href={routeHref({ name: "creator", creatorId: id, filters: {} })}>
              <Avatar name={row.nickname} size={40} />
              <div><strong>{row.nickname}</strong><small>{media[row.mediaType]} · {row.archiveNewItems ? t("自动下载") : t("仅保存信息")}</small></div>
            </a>
            <div className="nas-timing"><strong><Clock size={15} /> {t("每 {n} 分钟", { n: row.scanIntervalSeconds / 60 })}</strong>
              <small>{!row.enabled ? t("自动同步已暂停") : t("下次检查 {time}", { time: formatDateTime(row.nextScanAt) })}</small>
            </div>
            <div className="nas-actions">
              <Switch label={t("启用 {name} 的订阅", { name: row.nickname })} checked={row.enabled} disabled={busy} onChange={enabled => void act(() => saveSubscription(id, { ...row, enabled }), enabled ? t("已恢复订阅") : t("已暂停订阅"))} />
              <button className="btn btn-secondary btn-sm" disabled={busy || active} onClick={() => void act(() => scanSubscription(id, false), t("已请求增量同步"))}><ArrowClockwise size={15} />{t("增量")}</button>
              <button className="btn btn-secondary btn-sm" disabled={busy || active} onClick={() => void act(() => scanSubscription(id, true), t("已请求全量同步"))}>{t("全量")}</button>
              <button className="btn btn-ghost btn-sm" aria-expanded={editing === id} onClick={() => setEditing(editing === id ? null : id)}><SlidersHorizontal size={15} />{t("规则")}</button>
            </div>
          </div>
          {latest && <details className="nas-history"><summary>{t("最近记录")} · {states[latest.status] ?? latest.status} · {t("发现 {n} 条", { n: latest.discoveredCount })} {latest.errorCode}</summary>
            {row.history.map(h => <p key={h.id}>{formatDateTime(h.createdAt)} · {states[h.status] ?? h.status} · {t("发现 {n} 条，已下载 {saved} 条，失败 {failed} 条", { n: h.discoveredCount, saved: h.completedCount, failed: h.failedCount })} {h.errorCode}</p>)}
          </details>}
          {editing === id && <>
            <RuleForm row={row} busy={busy} close={() => setEditing(null)} submit={(_, rule) => void act(() => saveSubscription(id, rule), t("规则已保存"))} />
            <button className="btn btn-ghost btn-sm nas-danger" disabled={busy} onClick={() => {
              if (window.confirm(t("取消订阅「{name}」？已收录的作品会保留。", { name: row.nickname }))) void act(() => unsubscribe(id), t("已取消订阅"));
            }}>{t("取消订阅")}</button>
          </>}
        </article>;
      })}
    </section>}
  </>;
}
