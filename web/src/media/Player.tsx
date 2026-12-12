import {
  ArrowSquareOut,
  CaretDown,
  CaretLeft,
  CaretRight,
  CaretUp,
  ChatCircleDots,
  CloudArrowDown,
  CloudCheck,
  DownloadSimple,
  Heart,
  Info,
  LinkSimple,
  MusicNotesSimple,
  Play,
  Repeat,
  ShareFat,
  SpeakerHigh,
  SpeakerSlash,
  Star,
  X,
  ArrowClockwise,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type RefObject, type TouchEvent, type WheelEvent } from "react";

import { unsavedWorkRisk } from "../lib/creatorArchive";
import { archiveItem, checkRemoteAvailability, fetchItem, type FeedItem, type RemoteAvailability } from "../app/api";
import { useAppData } from "../app/appDataContext";
import { formatBytes, formatClock, formatCount, formatDate, formatDuration, formatRelative } from "../lib/format";
import { Avatar, Spinner } from "../ui/primitives";
import { AddToAlbumButton, NoteEditor, TagEditor } from "./Organize";
import { usePlaybackResume } from "./usePlaybackResume";
import { VideoControls } from "./VideoControls";
import { canStream, douyinUrl, itemDurationMs, itemTitle, streamUrl, thumbnailCandidates } from "./itemInfo";
import { t } from "../i18n/t";

const MUTED_KEY = "douzangjia.player.muted";
// v2: Douyin-style defaults (loop, panel closed) must apply once over old stored choices.
const AUTOPLAY_KEY = "douzangjia.player.v2.autonext";
const PANEL_KEY = "douzangjia.player.v2.panel";
const WHEEL_GAP_MS = 220;
/** How far Shift+←/→ jumps inside a video. */
const SEEK_SECONDS = 10;

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? fallback : value === "1";
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean) {
  try {
    window.localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Preferences are a convenience; playback works without storage.
  }
}

/** play() rejects when the browser blocks autoplay; the paused icon covers that. */
function safePlay(video: HTMLVideoElement) {
  const result = video.play() as Promise<void> | undefined;
  result?.catch(() => undefined);
}

const isDesktop = () => typeof window !== "undefined" && window.matchMedia?.("(min-width: 901px)").matches !== false;

/** Douyin writes counts tight: 1.2万, not 1.2 万. */
function railCount(value: number | undefined, fallback: string): string {
  return typeof value === "number" && value > 0 ? formatCount(value).replace(" ", "") : fallback;
}

/** The caption with every #tag set apart, as Douyin does; a tag searches for itself. */
function captionParts(text: string, onTag?: (tag: string) => void): ReactNode[] {
  return text.split(/(#[^\s#@]+)/).map((part, position) =>
    part.startsWith("#") && part.length > 1 ? (
      <strong
        key={position}
        className="player-hashtag"
        onClick={(event) => {
          if (!onTag) return;
          event.stopPropagation();
          onTag(part.slice(1));
        }}
      >
        {part}
      </strong>
    ) : (
      part
    ),
  );
}

/** "Song - Singer", or Douyin's own wording for a creator's original sound. */
function musicLine(item: FeedItem, name: string): string {
  const music = item.douyin?.music ?? null;
  const title = typeof music?.title === "string" ? music.title.trim() : "";
  const author = typeof music?.author === "string" ? music.author.trim() : "";
  if (title && author && !title.includes(author)) return `${title} - ${author}`;
  if (title) return title;
  return t("@{name}创作的原声", { name });
}

const REMOTE_LABEL: Record<RemoteAvailability["status"], { text: string; tone: string }> = {
  available: { text: t("抖音上仍可访问"), tone: "badge-success" },
  deleted: { text: t("抖音上已删除"), tone: "badge-danger" },
  private: { text: t("已设为私密"), tone: "badge-warning" },
  restricted: { text: t("访问受限"), tone: "badge-warning" },
  auth_required: { text: t("需要登录才能查看"), tone: "badge-warning" },
  rate_limited: { text: t("检查过于频繁"), tone: "badge-warning" },
  unknown: { text: t("尚未检查"), tone: "" },
};

export type PlayerProps = {
  items: FeedItem[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  hasMore?: boolean;
  onLoadMore?: () => void;
  onItemPatch?: (awemeId: string, patch: Partial<FeedItem>) => void;
  onOpenCreator?: (creatorId: string | null, name: string) => void;
  onSearch?: (term: string) => void;
  onOpenSource?: (sourceId: string) => void;
  onOpenAlbum?: (albumId: number) => void;
  onOpenTag?: (tag: string) => void;
};

export function Player({
  items,
  index,
  onIndexChange,
  onClose,
  hasMore = false,
  onLoadMore,
  onItemPatch,
  onOpenCreator,
  onSearch,
  onOpenSource,
  onOpenAlbum,
  onOpenTag,
}: PlayerProps) {
  const { toggleStar, toast } = useAppData();
  const item = items[index];
  const [muted, setMuted] = useState(() => readFlag(MUTED_KEY, false));
  // Like Douyin: the current video loops until you swipe; auto-advance is opt-in.
  const [autoNext, setAutoNext] = useState(() => readFlag(AUTOPLAY_KEY, false));
  const [panelOpen, setPanelOpen] = useState(() => isDesktop() && readFlag(PANEL_KEY, false));
  const [imageIndex, setImageIndex] = useState(0);
  const [captionExpanded, setCaptionExpanded] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const autoSaved = useRef(new Set<string>());
  // The streamed work whose download the player is waiting on.
  const [watching, setWatching] = useState<string | null>(null);
  // Works Douyin would not hand over just now; they fall back to the cover page.
  const [streamFailed, setStreamFailed] = useState<ReadonlySet<string>>(() => new Set());
  const stageRef = useRef<HTMLDivElement>(null);
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<number | undefined>(undefined);
  // The track follows the finger (shift, px); `animating` turns on the CSS slide.
  const [shift, setShift] = useState(0);
  const [animating, setAnimating] = useState(false);
  const pending = useRef<-1 | 0 | 1>(0);
  const wheel = useRef({ last: 0, moved: false });
  const drag = useRef<{ x: number; y: number; time: number; axis: "x" | "y" | null } | null>(null);

  const images = item ? item.media.filter((media) => media.type === "image") : [];
  const atStart = index <= 0;
  const atEnd = index >= items.length - 1 && !hasMore;

  const stageHeight = () => stageRef.current?.clientHeight || window.innerHeight;

  const finishSlide = useCallback(() => {
    const direction = pending.current;
    pending.current = 0;
    setAnimating(false);
    setShift(0);
    if (direction !== 0) onIndexChange(index + direction);
  }, [index, onIndexChange]);

  const go = useCallback(
    (direction: -1 | 1) => {
      if (pending.current !== 0) return;
      const next = index + direction;
      if (next < 0) {
        setAnimating(true);
        setShift(0);
        return;
      }
      if (next >= items.length) {
        if (hasMore) onLoadMore?.();
        setAnimating(true);
        setShift(0);
        return;
      }
      pending.current = direction;
      setAnimating(true);
      setShift(-direction * stageHeight());
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) finishSlide();
    },
    [finishSlide, hasMore, index, items.length, onLoadMore],
  );

  useEffect(() => {
    setImageIndex(0);
    setCaptionExpanded(false);
  }, [item?.awemeId]);

  useEffect(() => {
    if (hasMore && index >= items.length - 3) onLoadMore?.();
  }, [hasMore, index, items.length, onLoadMore]);

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const star = useCallback(async () => {
    if (!item) return;
    const result = await toggleStar(item);
    if (result !== null) onItemPatch?.(item.awemeId, { starred: result });
  }, [item, onItemPatch, toggleStar]);

  // A double tap only ever adds, like Douyin's heart; undoing is the rail button.
  const like = useCallback(() => {
    if (item && !item.starred) void star();
  }, [item, star]);

  const wake = useCallback(() => {
    setIdle(false);
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), 2400);
  }, []);

  useEffect(() => {
    wake();
    return () => window.clearTimeout(idleTimer.current);
  }, [wake, item?.awemeId]);

  const toggleMute = useCallback(() => {
    setMuted((value) => {
      writeFlag(MUTED_KEY, !value);
      return !value;
    });
  }, []);

  const togglePanel = useCallback(() => {
    setPanelOpen((value) => {
      writeFlag(PANEL_KEY, !value);
      return !value;
    });
  }, []);

  /** Turns the gallery page; returns false at either end so the caller can change item. */
  const stepImage = useCallback(
    (direction: -1 | 1) => {
      const next = imageIndex + direction;
      if (images.length < 2 || next < 0 || next >= images.length) return false;
      setImageIndex(next);
      return true;
    },
    [imageIndex, images.length],
  );

  useEffect(() => {
    /** Shift+←/→ inside a video; false when there is no video to move through. */
    function seek(seconds: number): boolean {
      const element = videoRef.current;
      if (!element || !Number.isFinite(element.duration) || element.duration <= 0) return false;
      element.currentTime = Math.min(Math.max(0, element.currentTime + seconds), Math.max(0, element.duration - 0.25));
      return true;
    }
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      switch (event.key) {
        case "Escape":
          event.preventDefault();
          onClose();
          break;
        case "ArrowDown":
        case "j":
        case "J":
          event.preventDefault();
          go(1);
          break;
        case "ArrowUp":
        case "k":
        case "K":
          event.preventDefault();
          go(-1);
          break;
        case "ArrowRight":
          event.preventDefault();
          if (event.shiftKey && seek(SEEK_SECONDS)) break;
          if (!stepImage(1)) go(1);
          break;
        case "ArrowLeft":
          event.preventDefault();
          if (event.shiftKey && seek(-SEEK_SECONDS)) break;
          if (!stepImage(-1)) go(-1);
          break;
        case " ": {
          const element = videoRef.current;
          if (!element) break;
          event.preventDefault();
          if (element.paused) safePlay(element);
          else element.pause();
          break;
        }
        case "m":
        case "M":
          toggleMute();
          break;
        case "s":
        case "S":
          void star();
          break;
        case "i":
        case "I":
          togglePanel();
          break;
        case "f":
        case "F":
          if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
          else void document.documentElement.requestFullscreen?.().catch(() => undefined);
          break;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, onClose, star, stepImage, toggleMute, togglePanel]);

  function onWheel(event: WheelEvent) {
    // A trackpad flick keeps firing inertia events for about a second; one
    // continuous gesture (no gap over WHEEL_GAP_MS) moves exactly one item.
    const now = performance.now();
    const continuing = now - wheel.current.last < WHEEL_GAP_MS;
    wheel.current.last = now;
    if (!continuing) wheel.current.moved = false;
    if (wheel.current.moved) return;
    if (Math.abs(event.deltaY) < 24 || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
    wheel.current.moved = true;
    go(event.deltaY > 0 ? 1 : -1);
  }

  function onTouchStart(event: TouchEvent) {
    if (pending.current !== 0) return;
    const touch = event.touches[0];
    drag.current = { x: touch.clientX, y: touch.clientY, time: performance.now(), axis: null };
    setAnimating(false);
  }

  function onTouchMove(event: TouchEvent) {
    const start = drag.current;
    if (!start) return;
    const touch = event.touches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (start.axis === null && Math.max(Math.abs(dx), Math.abs(dy)) > 8) {
      start.axis = Math.abs(dy) > Math.abs(dx) ? "y" : "x";
    }
    if (start.axis !== "y") return;
    // Resist past either end so the edge is felt rather than hit.
    const blocked = (dy > 0 && atStart) || (dy < 0 && atEnd);
    setShift(blocked ? dy * 0.25 : dy);
  }

  function onTouchEnd(event: TouchEvent) {
    const start = drag.current;
    drag.current = null;
    if (!start) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (start.axis === "y") {
      const velocity = Math.abs(dy) / Math.max(1, performance.now() - start.time);
      if (Math.abs(dy) > stageHeight() * 0.2 || (velocity > 0.5 && Math.abs(dy) > 30)) go(dy < 0 ? 1 : -1);
      else {
        setAnimating(true);
        setShift(0);
      }
    } else if (start.axis === "x" && Math.abs(dx) > 50) {
      stepImage(dx < 0 ? 1 : -1);
    }
  }

  async function copyLink() {
    if (!item) return;
    try {
      await navigator.clipboard.writeText(douyinUrl(item));
      toast(t("已复制抖音链接"));
    } catch {
      toast(t("复制失败"));
    }
  }

  // Opening a work that is not saved yet plays it from Douyin and saves it.
  useEffect(() => {
    if (!item || !canStream(item) || item.local.state === "skipped" || autoSaved.current.has(item.awemeId)) return;
    autoSaved.current.add(item.awemeId);
    setWatching(item.awemeId);
    // "waiting" also means "no download yet", and a queued one may sit behind
    // hours of retries: asking again moves it to the front.
    if (item.local.state === "downloading") return;
    const target = item;
    archiveItem(target.awemeId)
      .then(() => onItemPatch?.(target.awemeId, { local: { ...target.local, state: "waiting" } }))
      .catch(() => autoSaved.current.delete(target.awemeId));
  }, [item, onItemPatch]);

  // While a streamed work downloads, watch for it to land on the NAS.
  const watchedId = item && watching === item.awemeId && item.local.state !== "downloaded" ? item.awemeId : null;
  useEffect(() => {
    if (!watchedId) return;
    let stopped = false;
    let checks = 0;
    const timer = window.setInterval(() => {
      checks += 1;
      if (checks > 120) window.clearInterval(timer); // ten minutes is plenty for one work
      fetchItem(watchedId)
        .then((fresh) => {
          if (stopped) return;
          if (fresh.local.state === "downloaded" || fresh.local.state !== item?.local.state) {
            onItemPatch?.(watchedId, { local: fresh.local, media: fresh.media });
          }
        })
        .catch(() => undefined);
    }, 5000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
    // item.local.state is read fresh on each tick through the closure's item.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchedId, onItemPatch]);

  async function downloadNow(target: FeedItem | undefined = item) {
    if (!target) return;
    try {
      await archiveItem(target.awemeId);
      onItemPatch?.(target.awemeId, { local: { ...target.local, state: "waiting" } });
      toast(t("已加入下载队列"));
    } catch {
      toast(t("加入下载队列失败"));
    }
  }

  if (!item) {
    return (
      <div className="player" role="dialog" aria-modal="true" aria-label={t("播放器")}>
        <div className="player-stage">
          <Spinner size={28} />
        </div>
      </div>
    );
  }

  const name = item.creator?.nickname || item.author;
  const statistics = item.douyin?.statistics ?? {};
  const organized = Boolean(item.albums?.length || item.tags?.length || item.note);
  const currentVideo = item.media.find((media) => media.type === "video");
  const playable = (Boolean(currentVideo) && item.local.state === "downloaded") || (canStream(item) && !streamFailed.has(item.awemeId));
  // Previous, current and next sit on one track; keys keep each slide's element
  // (and the next video's preloaded buffer) when the window moves.
  const slides = [-1, 0, 1]
    .map((offset) => ({ offset, slide: items[index + offset] }))
    .filter((entry): entry is { offset: number; slide: FeedItem } => Boolean(entry.slide));

  return (
    <div className="player" role="dialog" aria-modal="true" aria-label={t("播放：{title}", { title: itemTitle(item) })}>
      <div
        ref={stageRef}
        className={`player-stage${idle ? " is-idle" : ""}`}
        onWheel={onWheel}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onPointerMove={wake}
        onPointerDown={wake}
      >
        <div
          className={`player-track${animating ? " is-animating" : ""}`}
          style={{ transform: `translate3d(0, ${shift}px, 0)` }}
          onTransitionEnd={(event) => {
            if (event.target === event.currentTarget) finishSlide();
          }}
        >
          {slides.map(({ offset, slide }) => (
            <PlayerSlide
              key={slide.awemeId}
              item={slide}
              offset={offset}
              videoRef={offset === 0 ? videoRef : undefined}
              muted={offset === 0 ? muted : true}
              loop={!autoNext}
              imageIndex={offset === 0 ? imageIndex : 0}
              onMutedChange={(value) => {
                setMuted(value);
                writeFlag(MUTED_KEY, value);
              }}
              onEnded={() => {
                if (autoNext && !atEnd) go(1);
              }}
              onDownload={() => void downloadNow(slide)}
              onLike={like}
              streamFailed={streamFailed.has(slide.awemeId)}
              onStreamError={() => setStreamFailed((failed) => new Set(failed).add(slide.awemeId))}
            />
          ))}
        </div>

        {playable ? <VideoControls key={item.awemeId} videoRef={videoRef} muted={muted} onToggleMute={toggleMute} /> : null}

        {images.length > 1 ? (
          <>
            <button type="button" className="icon-btn player-glass gallery-arrow is-prev" aria-label={t("上一张")} disabled={imageIndex === 0} onClick={() => stepImage(-1)}>
              <CaretLeft size={20} weight="bold" />
            </button>
            <button type="button" className="icon-btn player-glass gallery-arrow is-next" aria-label={t("下一张")} disabled={imageIndex === images.length - 1} onClick={() => stepImage(1)}>
              <CaretRight size={20} weight="bold" />
            </button>
            <div className="gallery-dots" aria-label={t("第 {current} 张，共 {total} 张", { current: imageIndex + 1, total: images.length })}>
              {images.map((image, position) => (
                <span key={image.id} className={position === imageIndex ? "is-active" : undefined} />
              ))}
            </div>
          </>
        ) : null}

        <div className="player-top">
          <button type="button" className="icon-btn player-glass" aria-label={t("关闭播放器")} onClick={onClose}>
            <X size={20} weight="bold" />
          </button>
          <span className="counter">
            {index + 1} / {items.length}
            {hasMore ? "+" : ""}
          </span>
          <span className="player-spacer" />
          {playable ? (
            <button type="button" className="icon-btn" aria-label={muted ? t("取消静音") : t("静音")} onClick={toggleMute}>
              {muted ? <SpeakerSlash size={20} /> : <SpeakerHigh size={20} />}
            </button>
          ) : null}
          <button
            type="button"
            className={`icon-btn${autoNext ? " is-active" : ""}`}
            aria-label={autoNext ? t("关闭自动连播") : t("开启自动连播")}
            aria-pressed={autoNext}
            title={autoNext ? t("自动连播：开") : t("自动连播：关（单个循环）")}
            onClick={() =>
              setAutoNext((value) => {
                writeFlag(AUTOPLAY_KEY, !value);
                return !value;
              })
            }
          >
            <Repeat size={20} />
          </button>
          <button type="button" className={`icon-btn${panelOpen ? " is-active" : ""}`} aria-label={t("作品详情")} aria-pressed={panelOpen} onClick={togglePanel}>
            <Info size={20} />
          </button>
        </div>

        <div className="player-arrows">
          <button type="button" className="icon-btn player-glass" aria-label={t("上一个")} disabled={atStart} onClick={() => go(-1)}>
            <CaretUp size={22} weight="bold" />
          </button>
          <button type="button" className="icon-btn player-glass" aria-label={t("下一个")} disabled={atEnd} onClick={() => go(1)}>
            <CaretDown size={22} weight="bold" />
          </button>
        </div>

        <div className="player-nav">
          <button type="button" className="player-rail-avatar" aria-label={t("打开 {name} 的主页", { name })} onClick={() => onOpenCreator?.(item.creatorId, name)}>
            <Avatar src={item.creator?.avatarUrl} name={name} />
          </button>
          <button
            type="button"
            className={`rail-action${item.starred ? " is-liked" : ""}`}
            aria-label={item.starred ? t("取消精选") : t("加入精选")}
            aria-pressed={Boolean(item.starred)}
            onClick={() => void star()}
          >
            <Heart size={36} weight="fill" />
            <span>{railCount(statistics.diggCount, t("精选"))}</span>
          </button>
          <span className="rail-action is-static" role="img" aria-label={t("评论没有存档")} title={t("评论没有存档")}>
            <ChatCircleDots size={36} weight="fill" />
            <span>{railCount(statistics.commentCount, t("评论"))}</span>
          </span>
          <button
            type="button"
            className={`rail-action${organized ? " is-organized" : ""}`}
            aria-label={t("收藏与整理")}
            aria-pressed={panelOpen}
            onClick={togglePanel}
          >
            <Star size={36} weight="fill" />
            <span>{railCount(statistics.collectCount, t("收藏"))}</span>
          </button>
          <button type="button" className="rail-action" aria-label={t("复制抖音链接")} onClick={() => void copyLink()}>
            <ShareFat size={36} weight="fill" />
            <span>{railCount(statistics.shareCount, t("分享"))}</span>
          </button>
        </div>

        <div className="player-caption">
          <div className="player-byline">
            <button type="button" className="player-author" onClick={() => onOpenCreator?.(item.creatorId, name)}>
              @{name}
            </button>
            {item.publishedAt ? <span className="player-date">· {formatRelative(item.publishedAt)}</span> : null}
          </div>
          {item.description ? (
            <p className={captionExpanded ? "is-expanded" : undefined} onClick={() => setCaptionExpanded((value) => !value)}>
              {captionParts(item.description, onSearch)}
            </p>
          ) : null}
          <div className="player-music">
            <MusicNotesSimple size={14} weight="bold" />
            <span>{musicLine(item, name)}</span>
          </div>
        </div>
      </div>

      {panelOpen ? (
        <DetailPanel
          item={item}
          onStar={() => void star()}
          onCopyLink={() => void copyLink()}
          onDownloadNow={() => void downloadNow()}
          onOpenCreator={onOpenCreator}
          onSearch={onSearch}
          onOpenSource={onOpenSource}
          onClose={togglePanel}
          onRemoteChecked={(remote) => onItemPatch?.(item.awemeId, { remoteAvailability: remote })}
          onPatch={(patch) => onItemPatch?.(item.awemeId, patch)}
          onOpenAlbum={onOpenAlbum}
          onOpenTag={onOpenTag}
        />
      ) : null}
    </div>
  );
}

/** One full-screen page of the vertical track. Only the current page plays. */
function PlayerSlide({
  item,
  offset,
  videoRef,
  muted,
  loop,
  imageIndex,
  onMutedChange,
  onEnded,
  onDownload,
  onLike,
  streamFailed,
  onStreamError,
}: {
  item: FeedItem;
  offset: number;
  videoRef?: RefObject<HTMLVideoElement | null>;
  muted: boolean;
  loop: boolean;
  imageIndex: number;
  onMutedChange: (muted: boolean) => void;
  onEnded: () => void;
  onDownload: () => void;
  onLike: () => void;
  streamFailed: boolean;
  onStreamError: () => void;
}) {
  const current = offset === 0;
  const element = useRef<HTMLVideoElement | null>(null);
  const slideRef = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(false);
  // The cover stands in until the first frame is drawn, so opening never shows black.
  const [firstFrame, setFirstFrame] = useState(false);
  const [slow, setSlow] = useState(false);
  const [measured, setMeasured] = useState<{ width: number; height: number } | null>(null);
  const [hearts, setHearts] = useState<{ id: number; x: number; y: number; tilt: number }[]>([]);
  const [fast, setFast] = useState(false);
  const clicks = useRef<{ last: number; timer?: number; swallow: boolean }>({ last: -Infinity, swallow: false });
  const hold = useRef<{ timer: number; x: number; y: number; rate: number; active: boolean } | null>(null);
  const images = item.media.filter((media) => media.type === "image");
  const video = item.media.find((media) => media.type === "video");
  const downloaded = item.local.state === "downloaded";
  const backdrop = thumbnailCandidates(item)[0];
  const risk = unsavedWorkRisk(item);
  const streaming = !downloaded && canStream(item) && !streamFailed;
  const wanted = video && downloaded ? video.url : streaming ? streamUrl(item.awemeId) : null;
  // Keep the stream that is already playing when the download lands; switching
  // to the NAS file mid-play would start the video over.
  const [firstSource] = useState(wanted);
  const playingStream = firstSource !== null && firstSource === streamUrl(item.awemeId);
  const source = playingStream && downloaded ? firstSource : wanted;

  const known = video?.technical?.width && video.technical.height ? { width: video.technical.width, height: video.technical.height } : null;
  const size = measured ?? known;
  // Upright videos fill a phone screen edge to edge, as on Douyin.
  const portrait = Boolean(size && size.height > size.width * 1.2);

  useEffect(() => {
    if (!current || firstFrame) return;
    const timer = window.setTimeout(() => setSlow(true), 800);
    return () => window.clearTimeout(timer);
  }, [current, firstFrame]);

  useEffect(() => () => {
    window.clearTimeout(clicks.current.timer);
    if (hold.current) window.clearTimeout(hold.current.timer);
  }, []);

  const setVideo = useCallback(
    (node: HTMLVideoElement | null) => {
      element.current = node;
      if (videoRef) videoRef.current = node;
    },
    [videoRef],
  );

  useEffect(() => {
    const node = element.current;
    if (!node) return;
    if (current) {
      // Coming back to an item starts it over, as on Douyin.
      if (node.ended || node.currentTime > 0) node.currentTime = 0;
      safePlay(node);
    } else {
      node.pause();
    }
  }, [current]);

  // Declared after the effect above, so a saved position wins over "start over".
  const resume = usePlaybackResume(item.awemeId, element, current && Boolean(video && downloaded), itemDurationMs(item));

  function togglePlay() {
    const node = element.current;
    if (!node || !current) return;
    if (node.paused) safePlay(node);
    else node.pause();
  }

  /** One tap pauses; a second within 300 ms is a double tap that drops a heart instead. */
  function onVideoClick(event: MouseEvent<HTMLVideoElement>) {
    const state = clicks.current;
    if (state.swallow) {
      state.swallow = false;
      return;
    }
    const now = performance.now();
    if (now - state.last < 300) {
      window.clearTimeout(state.timer);
      state.last = -Infinity;
      const box = slideRef.current?.getBoundingClientRect();
      const heart = { id: now, x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0), tilt: Math.round(Math.random() * 30 - 15) };
      setHearts((list) => [...list, heart]);
      window.setTimeout(() => setHearts((list) => list.filter((entry) => entry.id !== heart.id)), 900);
      onLike();
      return;
    }
    state.last = now;
    state.timer = window.setTimeout(togglePlay, 260);
  }

  /** Holding a finger on the video plays it at 2x until it lifts. */
  function onHoldStart(event: PointerEvent<HTMLVideoElement>) {
    if (event.pointerType === "mouse" || !current) return;
    const node = element.current;
    if (!node) return;
    const entry = { timer: 0, x: event.clientX, y: event.clientY, rate: node.playbackRate, active: false };
    entry.timer = window.setTimeout(() => {
      entry.active = true;
      clicks.current.swallow = true;
      node.playbackRate = 2;
      setFast(true);
    }, 400);
    hold.current = entry;
  }

  function onHoldMove(event: PointerEvent<HTMLVideoElement>) {
    const entry = hold.current;
    if (entry && !entry.active && Math.hypot(event.clientX - entry.x, event.clientY - entry.y) > 10) onHoldEnd();
  }

  function onHoldEnd() {
    const entry = hold.current;
    hold.current = null;
    if (!entry) return;
    window.clearTimeout(entry.timer);
    if (!entry.active) return;
    if (element.current) element.current.playbackRate = entry.rate;
    setFast(false);
  }

  return (
    <div ref={slideRef} className="player-slide" style={{ transform: `translate3d(0, ${offset * 100}%, 0)` }} aria-hidden={!current}>
      {backdrop ? <div className="player-backdrop" style={{ backgroundImage: `url("${backdrop}")` }} /> : null}
      <div className="player-media">
        {source ? (
          <>
            <video
              ref={setVideo}
              src={source}
              className={portrait ? "is-portrait" : undefined}
              poster={downloaded ? video?.posterUrl : undefined}
              // The next saved page buffers ahead so a swipe plays at once. A page
              // still on Douyin waits until it is opened: no extra Douyin traffic.
              preload={current ? "auto" : streaming || playingStream ? "none" : offset > 0 ? "auto" : "metadata"}
              playsInline
              muted={muted}
              loop={loop}
              onClick={onVideoClick}
              onPointerDown={onHoldStart}
              onPointerMove={onHoldMove}
              onPointerUp={onHoldEnd}
              onPointerCancel={onHoldEnd}
              onPointerLeave={onHoldEnd}
              onContextMenu={(event) => event.preventDefault()}
              onLoadedMetadata={(event) => {
                const { videoWidth, videoHeight } = event.currentTarget;
                if (videoWidth && videoHeight) setMeasured({ width: videoWidth, height: videoHeight });
              }}
              onLoadedData={() => setFirstFrame(true)}
              onPlaying={() => setFirstFrame(true)}
              onError={streaming ? onStreamError : undefined}
              onPlay={() => setPaused(false)}
              onPause={(event) => {
                setPaused(current && !event.currentTarget.ended);
                resume.onPause();
              }}
              onTimeUpdate={resume.onTimeUpdate}
              onVolumeChange={(event) => {
                if (current && event.currentTarget.muted !== muted) onMutedChange(event.currentTarget.muted);
              }}
              onEnded={() => {
                resume.onEnded();
                if (current) onEnded();
              }}
            />
            {!firstFrame && backdrop ? (
              <img className={`player-cover${portrait ? " is-portrait" : ""}`} src={backdrop} alt="" draggable={false} referrerPolicy="no-referrer" />
            ) : null}
            {current && !firstFrame && slow ? (
              <span className="player-loading" role="status" aria-label={t("加载中")}>
                <Spinner size={30} />
              </span>
            ) : null}
            {hearts.map((heart) => (
              <span key={heart.id} className="heart-burst" style={{ left: heart.x, top: heart.y, ["--tilt" as string]: `${heart.tilt}deg` }} aria-hidden="true">
                <Heart size={96} weight="fill" />
              </span>
            ))}
            {current && fast ? (
              <span className="player-fast" role="status">
                {t("2 倍速播放中")}
              </span>
            ) : null}
            {current && resume.resumedAt !== null ? (
              <div className="player-resume" role="status">
                <span>{t("从 {time} 继续播放", { time: formatClock(resume.resumedAt / 1000) })}</span>
                <button type="button" onClick={resume.restart}>
                  {t("从头看")}
                </button>
              </div>
            ) : null}
            {current && playingStream && downloaded ? (
              <span className="player-streaming is-saved" role="status">
                <CloudCheck size={14} weight="bold" />
                {t("已存到 NAS，下次直接从 NAS 播放")}
              </span>
            ) : null}
            {current && streaming ? (
              <span className="player-streaming" role="status">
                <CloudArrowDown size={14} weight="bold" />
                {item.local.state === "skipped" ? t("仅在线播放 · 已跳过下载") : item.local.state === "downloading" ? t("边看边存到 NAS…") : t("从抖音播放，同时存到 NAS")}
              </span>
            ) : null}
            {current && paused ? (
              <span className="player-paused" aria-hidden="true">
                <Play size={64} weight="fill" />
              </span>
            ) : null}
          </>
        ) : images.length > 0 ? (
          <img src={images[imageIndex]?.url} alt={itemTitle(item)} draggable={false} />
        ) : (
          <div className="player-empty">
            {backdrop ? <img src={backdrop} alt="" referrerPolicy="no-referrer" /> : null}
            <p>
              {risk === "lost"
                ? t("视频没有存下来，抖音上也看不到了，这里只留下封面和文字。")
                : risk === "at-risk"
                  ? t("视频还没存下来，抖音上可能很快就看不到了。")
                  : item.local.state === "failed"
                    ? t("这个作品下载失败了。")
                    : t("这个作品还没有下载到 NAS。")}
            </p>
            {current ? (
              <div className="player-empty-actions">
                {risk !== "lost" ? (
                  <button type="button" className="btn btn-primary btn-sm" onClick={onDownload}>
                    <CloudArrowDown size={16} weight="bold" />
                    {item.local.state === "failed" ? t("重新下载") : t("立即下载")}
                  </button>
                ) : null}
                <a className="btn btn-secondary btn-sm" href={douyinUrl(item)} target="_blank" rel="noreferrer">
                  <ArrowSquareOut size={16} weight="bold" />
                  {t("在抖音打开")}
                </a>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

function DetailPanel({
  item,
  onStar,
  onCopyLink,
  onDownloadNow,
  onOpenCreator,
  onSearch,
  onOpenSource,
  onClose,
  onRemoteChecked,
  onPatch,
  onOpenAlbum,
  onOpenTag,
}: {
  item: FeedItem;
  onPatch: (patch: Partial<FeedItem>) => void;
  onOpenAlbum?: (albumId: number) => void;
  onOpenTag?: (tag: string) => void;
  onStar: () => void;
  onCopyLink: () => void;
  onDownloadNow: () => void;
  onOpenCreator?: (creatorId: string | null, name: string) => void;
  onSearch?: (term: string) => void;
  onOpenSource?: (sourceId: string) => void;
  onClose: () => void;
  onRemoteChecked: (remote: RemoteAvailability) => void;
}) {
  const [checking, setChecking] = useState(false);
  const name = item.creator?.nickname || item.author;
  const statistics = item.douyin?.statistics ?? {};
  const stats = [
    [t("播放"), statistics.playCount],
    [t("点赞"), statistics.diggCount],
    [t("评论"), statistics.commentCount],
    [t("收藏"), statistics.collectCount],
    [t("分享"), statistics.shareCount],
  ].filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0);
  const primary = item.media[0];
  const technical = primary?.technical;
  const totalBytes = item.media.reduce((sum, media) => sum + (media.byteSize ?? 0), 0);
  const remote = item.remoteAvailability ?? { status: "unknown" as const, checkedAt: null, evidenceCode: null, lastAvailableAt: null };
  const remoteLabel = REMOTE_LABEL[remote.status];
  const downloaded = item.local.state === "downloaded";

  async function recheck() {
    setChecking(true);
    try {
      onRemoteChecked(await checkRemoteAvailability(item.awemeId));
    } catch {
      // Leave the previous verdict in place; the badge already says what we know.
    } finally {
      setChecking(false);
    }
  }

  return (
    <aside className="player-panel" aria-label={t("作品详情")}>
      <div className="player-panel-scroll">
        <div className="panel-top">
          <button type="button" className="panel-author" onClick={() => onOpenCreator?.(item.creatorId, name)}>
            <Avatar src={item.creator?.avatarUrl} name={name} />
            <span>
              <strong>{name}</strong>
              <small>{item.creator?.uniqueId ? t("抖音号 {id}", { id: item.creator.uniqueId }) : t("查看博主的全部作品")}</small>
            </span>
          </button>
          <button type="button" className="icon-btn icon-btn-sm" aria-label={t("收起详情")} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {item.description ? <p className="panel-desc">{item.description}</p> : null}
        {item.douyin?.hashtags.length ? (
          <div className="panel-tags">
            {item.douyin.hashtags.map((tag) => (
              <button key={tag} type="button" onClick={() => (onOpenTag ?? onSearch)?.(tag)}>
                #{tag}
              </button>
            ))}
          </div>
        ) : null}

        <div className="panel-actions">
          <button type="button" className={`panel-action${item.starred ? " is-active" : ""}`} onClick={onStar}>
            <Star size={20} weight={item.starred ? "fill" : "regular"} />
            {item.starred ? t("已精选") : t("精选")}
          </button>
          <AddToAlbumButton item={item} onItemPatch={onPatch} />
          {downloaded && primary ? (
            <a className="panel-action" href={primary.url} download={primary.relativePath?.split("/").pop() ?? undefined}>
              <DownloadSimple size={20} />
              {t("下载原片")}
            </a>
          ) : unsavedWorkRisk(item) === "lost" ? null : (
            <button type="button" className="panel-action" onClick={onDownloadNow}>
              <CloudArrowDown size={20} />
              {t("存到 NAS")}
            </button>
          )}
          <a className="panel-action" href={douyinUrl(item)} target="_blank" rel="noreferrer">
            <ArrowSquareOut size={20} />
            {t("抖音打开")}
          </a>
          <button type="button" className="panel-action" onClick={onCopyLink}>
            <LinkSimple size={20} />
            {t("复制链接")}
          </button>
        </div>

        <section className="panel-section">
          <h3>{t("我的整理")}</h3>
          {item.albums?.length ? (
            <div className="panel-links organize-albums">
              {item.albums.map((album) => (
                <button key={album.id} type="button" onClick={() => onOpenAlbum?.(album.id)}>
                  {album.name}
                </button>
              ))}
            </div>
          ) : null}
          <TagEditor item={item} onChange={(tags) => onPatch({ tags })} />
          {item.tags?.length && onOpenTag ? (
            <div className="panel-links tag-links">
              {item.tags.map((tag) => (
                <button key={tag} type="button" onClick={() => onOpenTag(tag)}>
                  查看 #{tag}
                </button>
              ))}
            </div>
          ) : null}
          <NoteEditor item={item} onChange={(note) => onPatch({ note })} />
        </section>

        {stats.length ? (
          <section className="panel-section">
            <h3>{t("抖音数据")}</h3>
            <dl className="panel-stats">
              {stats.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{formatCount(value)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}

        {item.collections.length ? (
          <section className="panel-section">
            <h3>{t("所在收藏夹")}</h3>
            <div className="panel-links">
              {item.collections.map((collection) => (
                <button key={collection.id} type="button" onClick={() => onOpenSource?.(`favorite_collection:${collection.id}`)}>
                  {collection.name}
                </button>
              ))}
            </div>
          </section>
        ) : null}

        <section className="panel-section">
          <h3>{t("抖音上的状态")}</h3>
          <div className="remote">
            <span className={`badge ${remoteLabel.tone}`}>{remoteLabel.text}</span>
            <button type="button" className="btn btn-ghost btn-sm remote-recheck" disabled={checking} onClick={() => void recheck()}>
              {checking ? <Spinner size={14} /> : <ArrowClockwise size={14} weight="bold" />}
              {checking ? t("检查中") : t("重新检查")}
            </button>
          </div>
        </section>

        <section className="panel-section">
          <h3>{t("档案信息")}</h3>
          <dl className="panel-rows">
            <div>
              <dt>{t("类型")}</dt>
              <dd>{item.type === "gallery" ? t("图集 · {n} 张", { n: Math.max(item.local.totalAssets, item.media.length) }) : t("视频")}</dd>
            </div>
            {formatDuration(itemDurationMs(item)) ? (
              <div>
                <dt>{t("时长")}</dt>
                <dd>{formatDuration(itemDurationMs(item))}</dd>
              </div>
            ) : null}
            <div>
              <dt>{t("本地状态")}</dt>
              <dd>{downloaded ? t("已保存 · {size}", { size: formatBytes(totalBytes) }) : item.local.state === "downloading" ? t("下载中") : item.local.state === "failed" ? t("下载失败") : item.local.state === "skipped" ? t("已跳过下载") : t("未下载")}</dd>
            </div>
            {technical?.width && technical.height ? (
              <div>
                <dt>{t("分辨率")}</dt>
                <dd>
                  {technical.width} × {technical.height}
                  {technical.fps && primary?.type === "video" ? ` · ${Math.round(technical.fps)} fps` : ""}
                </dd>
              </div>
            ) : null}
            {technical?.codec ? (
              <div>
                <dt>{t("编码")}</dt>
                <dd>
                  {technical.codec}
                  {technical.bitRate ? ` · ${(technical.bitRate / 1_000_000).toFixed(1)} Mbps` : ""}
                </dd>
              </div>
            ) : null}
            <div>
              <dt>{t("发布时间")}</dt>
              <dd>{formatDate(item.publishedAt)}</dd>
            </div>
            <div>
              <dt>{t("收藏时间")}</dt>
              <dd>{formatDate(item.archivedAt)}</dd>
            </div>
            <div>
              <dt>{t("作品 ID")}</dt>
              <dd className="num">{item.awemeId}</dd>
            </div>
            {primary?.relativePath ? (
              <div>
                <dt>{t("文件")}</dt>
                <dd className="is-wrap">{primary.relativePath}</dd>
              </div>
            ) : null}
          </dl>
        </section>

        <div className="panel-hint" aria-label={t("快捷键")}>
          <span><span className="kbd">↑</span><span className="kbd">↓</span>{t("切换")}</span>
          <span><span className="kbd">←</span><span className="kbd">→</span>{t("翻图")}</span>
          <span><span className="kbd">{t("空格")}</span>{t("暂停")}</span>
          <span><span className="kbd">Shift</span><span className="kbd">←</span><span className="kbd">→</span>{t("快退 / 快进")}</span>
          <span><span className="kbd">&lt;</span><span className="kbd">&gt;</span>{t("倍速")}</span>
          <span><span className="kbd">S</span>{t("精选")}</span>
          <span><span className="kbd">M</span>{t("静音")}</span>
          <span><span className="kbd">I</span>{t("详情")}</span>
          <span><span className="kbd">Esc</span>{t("关闭")}</span>
        </div>
      </div>
    </aside>
  );
}

