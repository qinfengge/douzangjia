import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import * as api from "../app/api";
import { WithAppData } from "../test/appData";
import { makeAppData } from "../test/makeAppData";
import { SubscriptionsPage } from "./SubscriptionsPage";
import { TrashPage } from "./TrashPage";

vi.mock("../app/api", async (original) => ({
  ...(await original<typeof api>()),
  fetchSubscriptions: vi.fn(),
  addSubscriptions: vi.fn(),
  saveSubscription: vi.fn(),
  fetchTrash: vi.fn(),
  purgeWork: vi.fn(),
  restoreWork: vi.fn(),
}));

// jsdom does not implement the native dialog methods.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  HTMLDialogElement.prototype.close ??= function () { this.open = false; };
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("submits batch profiles and metadata-only rules", async () => {
  vi.mocked(api.fetchSubscriptions).mockResolvedValue({ items: [] });
  vi.mocked(api.addSubscriptions).mockResolvedValue({ added: 2 });
  const user = userEvent.setup();
  render(<WithAppData value={makeAppData()}><SubscriptionsPage /></WithAppData>);
  await screen.findByText("还没有订阅");
  await user.click(screen.getByText("添加博主"));
  await user.type(screen.getByRole("textbox"), "creator-1{enter}creator-2");
  await user.selectOptions(screen.getByLabelText("同步范围"), "limit");
  await user.selectOptions(screen.getByLabelText("作品类型"), "gallery");
  await user.click(screen.getByLabelText("自动下载到 NAS"));
  await user.click(screen.getByText("添加订阅"));
  expect(api.addSubscriptions).toHaveBeenCalledWith(["creator-1", "creator-2"], expect.objectContaining({
    maxItems: 30, mediaType: "gallery", archiveNewItems: false,
  }));
});

it("shows the cached avatar, filters by handle and edits the selected creator", async () => {
  const row: api.SubscriptionRow = {
    creatorId: "creator-1", nickname: "旅行作者", uniqueId: "Travel123", avatarUrl: "/api/creators/creator-1/avatar",
    enabled: true, scanIntervalSeconds: 21600, archiveNewItems: true, mediaType: "all", priority: 100,
    since: null, maxItems: null, lastScanAt: null, nextScanAt: null, lastErrorCode: null,
    history: [{ id: 5, status: "running", createdAt: 10, discoveredCount: 79, completedCount: 12, failedCount: 0, errorCode: null }],
  };
  vi.mocked(api.fetchSubscriptions).mockResolvedValue({ items: [
    row, { ...row, creatorId: "creator-2", nickname: "小鹿", uniqueId: null, avatarUrl: null, enabled: false, history: [] },
  ] });
  vi.mocked(api.saveSubscription).mockResolvedValue(row);
  const user = userEvent.setup();
  render(<WithAppData value={makeAppData()}><SubscriptionsPage /></WithAppData>);
  const link = await screen.findByRole("link", { name: /旅行作者/ });
  const img = link.querySelector("img")!;
  expect(img).toHaveAttribute("src", row.avatarUrl);
  fireEvent.error(img);
  expect(link.querySelector(".avatar")).toHaveTextContent("旅");
  expect(screen.getByText("小")).toBeInTheDocument();
  await user.click(screen.getByText("已暂停"));
  expect(screen.queryByText("旅行作者")).not.toBeInTheDocument();
  await user.click(screen.getByText("全部"));
  await user.type(screen.getByRole("searchbox"), "travel");
  expect(screen.queryByText("小鹿")).not.toBeInTheDocument();
  expect(screen.getByText(/每 6 小时/)).toBeInTheDocument();
  expect(screen.getByText("增量")).toBeDisabled();
  await user.click(screen.getByText(/下载中 · 发现 79/));
  expect(screen.getByText(/发现 79 条，已下载 12/)).toBeVisible();
  await user.click(screen.getByText("规则"));
  expect(screen.getByRole("dialog")).toHaveAccessibleName(/旅行作者/);
  await user.click(screen.getByText("保存规则"));
  expect(api.saveSubscription).toHaveBeenCalledWith("creator-1", expect.objectContaining({ scanIntervalSeconds: 21600 }));
});

it("keeps the media when permanent removal is declined, and restores the work", async () => {
  vi.mocked(api.fetchTrash).mockResolvedValueOnce({ more: false, items: [
    { id: "734", description: "海边", author: "旅行作者", bytes: 50, purgedAt: null, removedAt: 1 },
  ] }).mockResolvedValue({ more: false, items: [] });
  vi.spyOn(window, "confirm").mockReturnValue(false);
  const user = userEvent.setup();
  render(<WithAppData value={makeAppData()}><TrashPage /></WithAppData>);
  await user.click(await screen.findByText("永久删除媒体"));
  expect(api.purgeWork).not.toHaveBeenCalled();
  await user.click(screen.getByText("恢复"));
  await waitFor(() => expect(api.restoreWork).toHaveBeenCalledWith("734"));
  expect(await screen.findByText("回收站是空的")).toBeInTheDocument();
});
