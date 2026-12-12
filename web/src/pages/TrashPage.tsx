import { ArrowCounterClockwise, Trash } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

import { fetchTrash, purgeWork, restoreWork, type RemovedWork } from "../app/api";
import { useAppData } from "../app/appDataContext";
import { t } from "../i18n/t";
import { formatBytes, formatDateTime } from "../lib/format";
import { EmptyState, ErrorState, PageHeader, Spinner } from "../ui/primitives";

export function TrashPage() {
  const { toast } = useAppData();
  const [page, setPage] = useState<{ items: RemovedWork[]; more: boolean } | null>(null);
  const [offset, setOffset] = useState(0);
  const [version, refresh] = useState(0);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    fetchTrash(offset).then(data => {
      if (!active) return;
      if (offset && !data.items.length) setOffset(offset - 50);
      else setPage(data);
      setError(false);
    }).catch(() => active && setError(true));
    return () => { active = false; };
  }, [offset, version]);

  async function change(item: RemovedWork, purge: boolean) {
    if (purge && !window.confirm(t("永久删除「{title}」在 NAS 的媒体文件和收藏夹硬链接？此操作无法撤销。将保留作品信息，继续阻止自动下载。", { title: item.description || item.id }))) return;
    setBusy(true);
    try {
      await (purge ? purgeWork(item.id) : restoreWork(item.id));
      toast(purge ? t("本地媒体已删除") : t("已恢复作品信息并解除忽略"));
      refresh(v => v + 1);
    } catch (e) {
      toast(e instanceof Error ? e.message : t("操作失败"));
      refresh(v => v + 1);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <PageHeader title={t("回收站")} subtitle={t("移除后保留文件并停止自动下载。永久删除媒体后，只能恢复作品信息。")}
      actions={<a className="btn btn-secondary" href="#/library">{t("返回作品库")}</a>} />
    {error ? <ErrorState onRetry={() => refresh(v => v + 1)} /> : !page ? <Spinner /> : !page.items.length ?
      <EmptyState icon={<Trash size={40} />} title={t("回收站是空的")} body={t("在作品库中选择一个或多个作品，即可移到这里。")} /> :
      <section className="panel nas-list">
        {page.items.map(item => <article className="nas-line nas-entry" key={item.id}>
          <div className="nas-work"><strong>{item.description || item.id}</strong>
            <small>{item.author} · {formatDateTime(item.removedAt)} · {item.purgedAt === -1 ? t("清理未完成") : item.purgedAt ? t("已删除媒体，正在忽略") : item.bytes ? formatBytes(item.bytes) : t("仅作品信息")}</small>
          </div>
          <div className="nas-actions">
            <button className="btn btn-secondary btn-sm" disabled={busy || item.purgedAt === -1} onClick={() => void change(item, false)}><ArrowCounterClockwise size={15} />{item.purgedAt ? t("解除忽略") : t("恢复")}</button>
            {(!item.purgedAt || item.purgedAt === -1) && <button className="btn btn-ghost btn-sm nas-danger" disabled={busy} onClick={() => void change(item, true)}>{item.purgedAt === -1 ? t("重试清理") : t("永久删除媒体")}</button>}
          </div>
        </article>)}
        {(page.more || offset > 0) && <div className="nas-actions">
          <button className="btn btn-secondary btn-sm" disabled={!offset || busy} onClick={() => setOffset(offset - 50)}>{t("上一页")}</button>
          <button className="btn btn-secondary btn-sm" disabled={!page.more || busy} onClick={() => setOffset(offset + 50)}>{t("下一页")}</button>
        </div>}
      </section>}
  </>;
}
