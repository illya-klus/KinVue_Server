import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { CallerUserGuard } from "../../common/guards/caller-user.guard";
import { NotificationsRepository } from "../../database/notifications.repository";

type AuthedRequest = Request & { callerUserId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller("notifications")
@UseGuards(CallerUserGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsRepository) {}

  @Get()
  public async list(@Req() request: AuthedRequest) {
    const [rows, unreadCount] = await Promise.all([
      this.notifications.listForRecipient(request.callerUserId),
      this.notifications.countUnread(request.callerUserId),
    ]);
    return {
      unreadCount,
      items: rows.map((row) => ({
        id: row.notification_id,
        type: row.type,
        payload: row.payload,
        readAt: row.read_at,
        createdAt: row.created_at,
      })),
    };
  }

  @Post(":notificationId/read")
  public async markRead(
    @Req() request: AuthedRequest,
    @Param("notificationId") notificationId: string,
  ) {
    // The column is UUID: any other value would be a Postgres error (500).
    if (!UUID.test(notificationId)) {
      throw new NotFoundException("Notification not found");
    }
    const updated = await this.notifications.markRead(
      request.callerUserId,
      notificationId,
    );
    if (!updated) {
      throw new NotFoundException("Notification not found");
    }
    return { ok: true };
  }
}
