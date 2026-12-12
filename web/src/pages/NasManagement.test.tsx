import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import * as api from "../app/api";
import { WithAppData } from "../test/appData";
import { makeAppData } from "../test/makeAppData";
import { SubscriptionsPage } from "./SubscriptionsPage";
import { TrashPage } from "./TrashPage";

vi.mock("../app/api", async (original) => ({
  ...(await original<typeof api>()),
  fetchSubscriptions: vi.fn(),
  addSubscriptions: vi.fn(),
  fetchTrash: vi.fn(),
  purgeWork: vi.fn(),
  restoreWork: vi.fn(),
}));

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
