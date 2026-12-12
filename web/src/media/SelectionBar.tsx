import { CloudArrowDown, Export, FolderPlus, Hash, Star, Trash, X } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

import { EXPORT_SELECTION_LIMIT, archiveSelection, bulkStar, moveToTrash, exportUrl, type FeedItem } from "../app/api";
import { useAppData } from "../app/appDataContext";
import { Spinner } from "../ui/primitives";
import { AlbumPicker, BulkTagPicker } from "./Organize";
import { t } from "../i18n/t";

export function SelectionBar({
  items,
  selected,
  onSelectAll,
  onClear,
  onRemoved,
  onItemsPatched,
}: {
  items: FeedItem[];
  selected: Set<string>;
  onSelectAll: () => void;
  onClear: () => void;
  onRemoved?: () => void;
  onItemsPatched: (ids: string[], patch: Partial<FeedItem>) => void;
}) {
  const { toast } = useAppData();
  const [albumOpen, setAlbumOpen] = useState(false);
  const [tagOpen, setTagOpen] = useState(false);
  const [busy, setBusy] = useState<"star" | "download" | "remove" | null>(null);
  const ids = [...selected];
  const chosen = items.filter((item) => selected.has(item.awemeId));
  const allStarred = chosen.length > 0 && chosen.every((item) => item.starred);
  const notOnNas = chosen.filter((item) => item.local.state !== "downloaded").length;
  const onNas = chosen.filter((item) => item.local.state === "downloaded").map((item) => item.awemeId);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClear();
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
        const target = event.target as HTMLElement | null;
        if (target && ["INPUT", "TEXTAREA"].includes(target.tagName)) return;
        event.preventDefault();
        onSelectAll();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClear, onSelectAll]);

  async function star() {
    setBusy("star");
    try {
      await bulkStar(ids, !allStarred);
      onItemsPatched(ids, { starred: !allStarred });
      toast(allStarred ? t("已取消 {n} 个精选", { n: ids.length }) : t("已精选 {n} 个作品", { n: ids.length }));
    } catch {
      toast(t("操作失败"));
    } finally {
      setBusy(null);
    }
  }

  async function download() {
    setBusy("download");
    try {
      const result = await archiveSelection(ids);
      toast(result.skipped ? t("已加入下载，{n} 个暂时拿不到媒体信息", { n: result.skipped }) : t("已加入下载队列"));
      onItemsPatched(
        chosen.filter((item) => item.local.state !== "downloaded").map((item) => item.awemeId),
        { local: { state: "waiting", readyAssets: 0, totalAssets: 1, downloadedBytes: 0, totalBytes: null } },
      );
    } catch {
      toast(t("加入下载队列失败"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="selection-bar" role="toolbar" aria-label={t("批量操作")}>
      <strong className="num">{t("已选 {n} 个", { n: ids.length })}</strong>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onSelectAll}>
        {t("全选已加载")}
      </button>
      <span className="toolbar-spacer" />
      <span className="popover-anchor selection-album">
        <button type="button" className="btn btn-secondary btn-sm" disabled={!ids.length} aria-expanded={albumOpen} onClick={() => { setTagOpen(false); setAlbumOpen((value) => !value); }}>
          <FolderPlus size={15} weight="bold" />
          {t("加入相册")}
        </button>
        {albumOpen ? <AlbumPicker itemIds={ids} onClose={() => setAlbumOpen(false)} /> : null}
      </span>
      <span className="popover-anchor selection-album">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!ids.length}
          aria-expanded={tagOpen}
          onClick={() => {
            setAlbumOpen(false);
            setTagOpen((value) => !value);
          }}
        >
          <Hash size={15} weight="bold" />
          {t("加标签")}
        </button>
        {tagOpen ? (
          <BulkTagPicker
            itemIds={ids}
            onTagged={(tagsById) => {
              for (const [id, tags] of Object.entries(tagsById)) onItemsPatched([id], { tags });
            }}
            onClose={() => setTagOpen(false)}
          />
        ) : null}
      </span>
      <button type="button" className="btn btn-secondary btn-sm" disabled={!ids.length || busy !== null} onClick={() => void star()}>
        {busy === "star" ? <Spinner size={14} /> : <Star size={15} weight={allStarred ? "fill" : "bold"} />}
        {allStarred ? t("取消精选") : t("精选")}
      </button>
      {onNas.length && onNas.length <= EXPORT_SELECTION_LIMIT ? (
        <a className="btn btn-secondary btn-sm" href={exportUrl({ itemIds: onNas })} download title={t("打包下载已存到 NAS 的作品，每个都附带标题、博主等信息")}>
          <Export size={15} weight="bold" />
          {t("导出 ({n})", { n: onNas.length })}
        </a>
      ) : (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!onNas.length}
          title={onNas.length ? undefined : t("选中的作品还没有存到 NAS")}
          onClick={() => toast(t("一次最多导出 {n} 个，整个相册导出没有限制", { n: EXPORT_SELECTION_LIMIT }))}
        >
          <Export size={15} weight="bold" />
          {onNas.length ? t("导出 ({n})", { n: onNas.length }) : t("导出")}
        </button>
      )}
      <button type="button" className="btn btn-primary btn-sm" disabled={!notOnNas || busy !== null} onClick={() => void download()}>
        {busy === "download" ? <Spinner size={14} /> : <CloudArrowDown size={15} weight="bold" />}
        存到 NAS{notOnNas ? ` (${notOnNas})` : ""}
      </button>
      <button type="button" className="btn btn-secondary btn-sm nas-danger" disabled={!ids.length || busy !== null} onClick={async () => {
        if (!window.confirm(t("将 {n} 个作品从所有本地来源移到回收站？文件保留，自动下载暂停，不影响抖音。", { n: ids.length }))) return;
        setBusy("remove");
        try {
          const result = await moveToTrash({ itemIds: ids });
          toast(t("已移到回收站，共 {n} 个作品", { n: result.removed }));
          onClear();
          onRemoved?.();
        } catch (error) {
          toast(error instanceof Error ? error.message : t("操作失败"));
        } finally {
          setBusy(null);
        }
      }}><Trash size={15} />{t("移除")}</button>
      <button type="button" className="icon-btn" aria-label={t("退出选择")} onClick={onClear}>
        <X size={18} weight="bold" />
      </button>
    </div>
  );
}
