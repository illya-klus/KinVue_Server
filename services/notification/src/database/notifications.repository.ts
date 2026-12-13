import { Injectable } from "@nestjs/common";
import type { NotificationEvent } from "@kinvue/contracts";
import type { NotificationRow } from "./database.service";
import { DatabaseService } from "./database.service";

@Injectable()
export class NotificationsRepository {
  constructor(private readonly db: DatabaseService) {}

  public async isEventProcessed(eventId: string): Promise<boolean> {
    const result = await this.db.query<{ event_id: string }>(
      `SELECT event_id FROM processed_notification_events WHERE event_id = $1`,
      [eventId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  public async insertNotificationIfNewEvent(
    event: NotificationEvent,
  ): Promise<"duplicate" | "created"> {
    // One statement, so one transaction: the event is marked processed only
    // together with its notification row. A failed insert leaves nothing
    // behind and a redelivery or DLQ replay creates the notification.
    const result = await this.db.query(
      `WITH marked AS (
         INSERT INTO processed_notification_events (event_id)
         VALUES ($1)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id
       )
       INSERT INTO notifications (recipient_id, type, payload)
       SELECT $2, $3, $4::jsonb FROM marked`,
      [event.eventId, event.recipientId, event.type, JSON.stringify(event)],
    );
    return (result.rowCount ?? 0) > 0 ? "created" : "duplicate";
  }

  public async listForRecipient(
    recipientId: string,
    limit = 50,
  ): Promise<NotificationRow[]> {
    const result = await this.db.query<NotificationRow>(
      `SELECT notification_id, recipient_id, type, payload, read_at, created_at
       FROM notifications
       WHERE recipient_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [recipientId, limit],
    );
    return result.rows;
  }

  /** Unread total for the bell; the list itself is capped (listForRecipient). */
  public async countUnread(recipientId: string): Promise<number> {
    const result = await this.db.query<{ unread: string }>(
      `SELECT count(*) AS unread
       FROM notifications
       WHERE recipient_id = $1 AND read_at IS NULL`,
      [recipientId],
    );
    return Number(result.rows[0]?.unread ?? 0);
  }

  public async markRead(
    recipientId: string,
    notificationId: string,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE notifications
       SET read_at = COALESCE(read_at, NOW())
       WHERE notification_id = $1 AND recipient_id = $2`,
      [notificationId, recipientId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
