import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import type { NotificationEvent } from "@kinvue/contracts";
import type { DatabaseService } from "./database.service";
import { NotificationsRepository } from "./notifications.repository";

// Needs a throwaway PostgreSQL 16, e.g.
//   docker run --rm -d -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=test postgres:16-alpine
//   NOTIFICATIONS_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:55432/postgres
const testDatabaseUrl = process.env["NOTIFICATIONS_TEST_DATABASE_URL"];
const integration = testDatabaseUrl ? describe : describe.skip;

const event = (recipientId: string): NotificationEvent => ({
  eventId: randomUUID(),
  occurredAt: new Date().toISOString(),
  recipientId,
  type: "FRIEND_REQUEST_CREATED",
  producer: "users",
  payload: { friendshipId: randomUUID(), fromUserId: randomUUID() },
});

integration("NotificationsRepository persistence", () => {
  let pool: pg.Pool;
  let repository: NotificationsRepository;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: testDatabaseUrl });
    await pool.query(
      readFileSync(
        join(__dirname, "..", "..", "migrations", "001_notifications.sql"),
        "utf8",
      ),
    );
    const db = {
      query: (text: string, params?: unknown[]) => pool.query(text, params),
    } as unknown as DatabaseService;
    repository = new NotificationsRepository(db);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("stores a new event once and reports the redelivery as duplicate", async () => {
    const recipientId = randomUUID();
    const first = event(recipientId);
    expect(await repository.insertNotificationIfNewEvent(first)).toBe(
      "created",
    );
    expect(await repository.insertNotificationIfNewEvent(first)).toBe(
      "duplicate",
    );
    const rows = await repository.listForRecipient(recipientId);
    expect(rows).toHaveLength(1);
  });

  it("does not mark the event processed when the notification row fails", async () => {
    const failing = event("not-a-uuid");
    // The notifications insert fails (recipient_id is UUID). Before the fix the
    // event id was already recorded, so the replay was acked as "duplicate"
    // and the person never got the notification.
    await expect(
      repository.insertNotificationIfNewEvent(failing),
    ).rejects.toThrow();
    expect(await repository.isEventProcessed(failing.eventId)).toBe(false);

    const recipientId = randomUUID();
    const replayed = { ...failing, recipientId };
    expect(await repository.insertNotificationIfNewEvent(replayed)).toBe(
      "created",
    );
    expect(await repository.listForRecipient(recipientId)).toHaveLength(1);
  });

  it("concurrent deliveries of one event create exactly one notification", async () => {
    const recipientId = randomUUID();
    const same = event(recipientId);
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () =>
        repository.insertNotificationIfNewEvent(same),
      ),
    );
    expect(outcomes.filter((o) => o === "created")).toHaveLength(1);
    expect(await repository.listForRecipient(recipientId)).toHaveLength(1);
  });

  it("counts every unread notification, beyond the 50-item page", async () => {
    const recipientId = randomUUID();
    for (let i = 0; i < 55; i += 1) {
      await repository.insertNotificationIfNewEvent(event(recipientId));
    }
    const page = await repository.listForRecipient(recipientId);
    expect(page).toHaveLength(50);
    expect(await repository.countUnread(recipientId)).toBe(55);
    expect(
      await repository.markRead(recipientId, page[0]!.notification_id),
    ).toBe(true);
    expect(await repository.countUnread(recipientId)).toBe(54);
    expect(await repository.countUnread(randomUUID())).toBe(0);
  });
});
