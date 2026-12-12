import { ArrowClockwise, CaretDown, CheckCircle, Clock, ClockCounterClockwise, CloudArrowDown, MagnifyingGlass, Plus, Rss, SlidersHorizontal, WarningCircle, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { addSubscriptions, fetchSubscriptions, saveSubscription, scanSubscription, unsubscribe, type SubscriptionRow, type SyncRule } from "../app/api";
import { useAppData } from "../app/appDataContext";
import { routeHref } from "../app/router";
import { t } from "../i18n/t";
import { formatDateTime } from "../lib/format";
import { Avatar, EmptyState, ErrorState, PageHeader, Segmented, Spinner, Switch } from "../ui/primitives";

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
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={close}>{t("取消")}</button>
      <button className="btn btn-primary btn-sm" disabled={busy}>{row ? t("保存规则") : t("添加订阅")}</button>
    </div>
  </form>;
}

function intervalLabel(seconds: number) {
  if (seconds % 86400 === 0) return t("每 {n} 天", { n: seconds / 86400 });
  if (seconds % 3600 === 0) return t("每 {n} 小时", { n: seconds / 3600 });
  return t("每 {n} 分钟", { n: seconds / 60 });
}

function SyncHistory({ history }: Pick<SubscriptionRow, "history">) {
  const latest = history[0];
  if (!latest) return <div className="sub-info"><ClockCounterClockwise size={16} />{t("暂无同步记录")}</div>;
  const status = latest.status;
  const label = states[status] ?? status;
  return (
    <details className="sub-history">
      <summary className="sub-info">
        {status === "completed" ? <CheckCircle size={16} weight="fill" color="var(--success)" />
          : status === "failed" ? <WarningCircle size={16} weight="fill" color="var(--danger-text)" />
          : status === "running" || status === "discovering" ? <Spinner size={16} />
          : <ClockCounterClockwise size={16} />}
        <span>{label} · {t("发现 {n} 条", { n: latest.discoveredCount })}
          {latest.completedCount > 0 && <> · {t("已下载 {n} 条", { n: latest.completedCount })}</>}
          {latest.failedCount > 0 && <> · {t("失败 {n} 条", { n: latest.failedCount })}</>}
        </span>
        <span className="sr-only">{t("最近记录")}</span>
        <CaretDown className="sub-chevron" size={14} />
      </summary>
      <ol>
        {history.map(h => <li key={h.id}>
          <strong>{formatDateTime(h.createdAt)} · {states[h.status] ?? h.status}</strong>
          <div>{t("发现 {n} 条，已下载 {saved} 条，失败 {failed} 条", { n: h.discoveredCount, saved: h.completedCount, failed: h.failedCount })} {h.errorCode}</div>
        </li>)}
      </ol>
    </details>
  );
}

function RuleDialog({ row, busy, close, submit, remove, error }: {
  row?: SubscriptionRow; busy: boolean; close: () => void;
  submit: (profiles: string[], rule: SyncRule) => void; remove: () => void; error: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} className="modal sub-dialog" aria-labelledby="sub-title"
      onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
      <div className="modal-head">
        <h2 id="sub-title">{row ? t("订阅规则 · {name}", { name: row.nickname }) : t("添加博主")}</h2>
        <button type="button" className="icon-btn icon-btn-sm" aria-label={t("关闭")} disabled={busy} onClick={close}><X size={16} /></button>
      </div>
      <p>{t("增量和全量同步都会遵守以下规则。")}</p>
      <RuleForm row={row} busy={busy} close={close} submit={submit} />
      {error && <p role="alert">{error}</p>}
      {row && <button className="btn btn-ghost btn-sm nas-danger" disabled={busy} onClick={remove}>{t("取消订阅")}</button>}
    </dialog>
  );
}

export function SubscriptionsPage() {
  const { toast } = useAppData();
  const [items, setItems] = useState<SubscriptionRow[] | null>(null);
  const [editing, setEditing] = useState<SubscriptionRow | "add" | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "enabled" | "paused">("all");
  const [formError, setFormError] = useState("");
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
      const message = e instanceof Error ? e.message : t("操作失败");
      if (editing) setFormError(message);
      else toast(message);
    } finally {
      setBusy(false);
    }
  }

  const enabledCount = items?.filter(row => row.enabled).length ?? 0;
  const query = search.trim().toLowerCase();
  const visible = items?.filter(row =>
    (filter === "all" || row.enabled === (filter === "enabled")) &&
    [row.nickname, row.uniqueId, row.creatorId].some(value => value?.toLowerCase().includes(query))
  );
  function edit(row: SubscriptionRow | "add" | null) {
    setFormError("");
    setEditing(row);
  }

  return <>
    <PageHeader title={t("订阅管理")}
      subtitle={items?.length ? t("共 {n} 位博主 · 已启用 {enabled} 位", { n: items.length, enabled: enabledCount }) : undefined}
      actions={<button className="btn btn-primary" onClick={() => edit("add")}><Plus size={16} weight="bold" />{t("添加博主")}</button>} />
    {error ? <ErrorState onRetry={() => refresh(v => v + 1)} /> : !items ? <div className="state"><Spinner size={24} /></div> : !items.length ? (
      <EmptyState icon={<Rss size={40} weight="duotone" />} title={t("还没有订阅")} body={t("添加博主主页链接，或在博主详情中开启自动收录。")} />
    ) : <>
      <div className="toolbar sub-toolbar">
        <label className="search search-inline">
          <MagnifyingGlass size={16} weight="bold" />
          <input type="search" value={search} onChange={event => setSearch(event.target.value)}
            placeholder={t("按昵称或抖音号查找")} aria-label={t("查找博主")} />
        </label>
        <Segmented label={t("订阅状态")} value={filter} onChange={setFilter} options={[
          { value: "all", label: t("全部") }, { value: "enabled", label: t("已启用") }, { value: "paused", label: t("已暂停") },
        ]} />
      </div>
      {!visible?.length ? <EmptyState icon={<MagnifyingGlass size={40} weight="duotone" />} title={t("没有找到博主")}
        action={<button className="btn btn-secondary" onClick={() => { setSearch(""); setFilter("all"); }}>{t("清除筛选")}</button>} />
        : <div className="creator-grid sub-grid">
          {visible.map(row => {
            const id = row.creatorId;
            const active = ["queued", "discovering", "running", "paused"].includes(row.history[0]?.status);
            return (
              <article className="card sub-card" key={id}>
                <header>
                  <a className="creator-card" href={routeHref({ name: "creator", creatorId: id, filters: {} })}>
                    <Avatar key={row.avatarUrl} src={row.avatarUrl} name={row.nickname} />
                    <div>
                      <strong title={row.nickname}>{row.nickname}</strong>
                      <small>{row.uniqueId ? t("抖音号 {id}", { id: row.uniqueId }) : t("抖音号暂未获取")}</small>
                    </div>
                  </a>
                  <Switch label={t("启用 {name} 的订阅", { name: row.nickname })} checked={row.enabled} disabled={busy}
                    onChange={enabled => void act(() => saveSubscription(id, { ...row, enabled }), enabled ? t("已恢复订阅") : t("已暂停订阅"))} />
                </header>
                <div className="sub-info">
                  <Clock size={16} />
                  <span>{intervalLabel(row.scanIntervalSeconds)} · {!row.enabled ? t("自动同步已暂停") :
                    row.nextScanAt ? t("下次检查 {time}", { time: formatDateTime(row.nextScanAt) }) : t("等待首次检查")}</span>
                </div>
                <div className="sub-info">
                  <CloudArrowDown size={16} />
                  <span>{media[row.mediaType]} · {row.archiveNewItems ? t("自动下载") : t("仅保存信息")}
                    {row.maxItems ? <> · {t("最多 {n} 条", { n: row.maxItems })}</> : row.since ? <> · {t("{date} 起", { date: day(row.since) })}</> : null}
                  </span>
                </div>
                <SyncHistory history={row.history} />
                <footer>
                  <button className="btn btn-secondary btn-sm" disabled={busy || active} onClick={() => void act(() => scanSubscription(id, false), t("已请求增量同步"))}>
                    <ArrowClockwise size={15} />{t("增量")}
                  </button>
                  <button className="btn btn-secondary btn-sm" disabled={busy || active} onClick={() => void act(() => scanSubscription(id, true), t("已请求全量同步"))}>{t("全量")}</button>
                  <button className="btn btn-ghost btn-sm" aria-haspopup="dialog" disabled={busy} onClick={() => edit(row)}><SlidersHorizontal size={15} />{t("规则")}</button>
                </footer>
              </article>
            );
          })}
        </div>}
    </>}
    {editing && <RuleDialog row={editing === "add" ? undefined : editing} busy={busy} close={() => edit(null)} error={formError}
      submit={(profiles, rule) => {
        if (editing === "add") {
          void act(async () => {
            const result = await addSubscriptions(profiles, rule);
            setSearch("");
            setFilter("all");
            return result;
          }, t("已添加"));
        } else {
          void act(() => saveSubscription(editing.creatorId, rule), t("规则已保存"));
        }
      }}
      remove={() => {
        if (editing !== "add" && window.confirm(t("取消订阅「{name}」？已收录的作品会保留。", { name: editing.nickname }))) {
          void act(() => unsubscribe(editing.creatorId), t("已取消订阅"));
        }
      }} />}
  </>;
}
