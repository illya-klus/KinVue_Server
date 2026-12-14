import { NotFoundException } from "@nestjs/common";
import type { NotificationsRepository } from "../../database/notifications.repository";
import { NotificationsController } from "./notifications.controller";

describe("NotificationsController.markRead", () => {
  const request = {
    callerUserId: "550e8400-e29b-41d4-a716-446655440001",
  } as never;

  it("answers 404 for an id that is not a UUID without querying Postgres", async () => {
    // Before: the UUID column rejected the value (22P02) and the API answered 500.
    const markRead = jest.fn();
    const controller = new NotificationsController({
      markRead,
    } as unknown as NotificationsRepository);
    for (const id of ["abc", "1; DROP TABLE notifications", "сповіщення-🎬"]) {
      await expect(controller.markRead(request, id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }
    expect(markRead).not.toHaveBeenCalled();
  });

  it("marks an existing notification read", async () => {
    const markRead = jest.fn().mockResolvedValue(true);
    const controller = new NotificationsController({
      markRead,
    } as unknown as NotificationsRepository);
    const id = "550E8400-E29B-41D4-A716-446655440009";
    await expect(controller.markRead(request, id)).resolves.toEqual({
      ok: true,
    });
    expect(markRead).toHaveBeenCalledWith(
      "550e8400-e29b-41d4-a716-446655440001",
      id,
    );
  });
});

describe("NotificationsController.list", () => {
  const request = {
    callerUserId: "550e8400-e29b-41d4-a716-446655440001",
  } as never;

  it("reports the unread total separately from the capped page (D4)", async () => {
    // Before: the client counted unread items inside the 50-item page only.
    const rows = Array.from({ length: 50 }, (_, i) => ({
      notification_id: `id-${i}`,
      recipient_id: "550e8400-e29b-41d4-a716-446655440001",
      type: "ROOM_INVITED",
      payload: {},
      read_at: null,
      created_at: new Date(0),
    }));
    const listForRecipient = jest.fn().mockResolvedValue(rows);
    const countUnread = jest.fn().mockResolvedValue(73);
    const controller = new NotificationsController({
      listForRecipient,
      countUnread,
    } as unknown as NotificationsRepository);
    const result = await controller.list(request);
    expect(result.items).toHaveLength(50);
    expect(result.unreadCount).toBe(73);
    expect(countUnread).toHaveBeenCalledWith(
      "550e8400-e29b-41d4-a716-446655440001",
    );
  });
});
