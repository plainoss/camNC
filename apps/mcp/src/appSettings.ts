import { buildAppSettingsView, parseStoredEnvelope, type AppSettingsView, type StoredBit } from './appSettingsEnvelope';
import { applyAppSettingsPatch, type AppSettingsPatch } from './appSettingsPatch';

export * from './appSettingsEnvelope';
export * from './appSettingsPatch';

const kMaxWriteRetries = 3;

export async function readUserAppSettings(db: D1Database, userId: string): Promise<AppSettingsView> {
  const row = await db
    .prepare('SELECT settings, updated_at FROM users WHERE id = ?')
    .bind(userId)
    .first<{ settings: string; updated_at: string }>();
  const envelope = parseStoredEnvelope(row?.settings ?? null);
  return buildAppSettingsView(envelope, {
    hasSavedSettings: Boolean(row),
    updatedAt: row?.updated_at ?? null,
  });
}

export async function updateUserAppSettings(
  db: D1Database,
  userId: string,
  patch: AppSettingsPatch
): Promise<{
  updatedAt: string | null;
  changes: string[];
  addedBits: Array<StoredBit & { bitKey: string }>;
  settings: AppSettingsView;
}> {
  for (let attempt = 0; attempt < kMaxWriteRetries; attempt++) {
    const existing = await db
      .prepare('SELECT settings, updated_at FROM users WHERE id = ?')
      .bind(userId)
      .first<{ settings: string; updated_at: string }>();

    const currentEnvelope = parseStoredEnvelope(existing?.settings ?? null);
    const applied = applyAppSettingsPatch(currentEnvelope, patch);
    if (applied.changes.length === 0) {
      const updatedAt = existing?.updated_at ?? null;
      return {
        updatedAt,
        changes: [],
        addedBits: [],
        settings: buildAppSettingsView(currentEnvelope, { hasSavedSettings: Boolean(existing), updatedAt }),
      };
    }
    const serialized = JSON.stringify(applied.envelope);

    const nowMs = Date.now();
    const prevMs = existing ? Date.parse(existing.updated_at) : NaN;
    // Monotonic updated_at matches apps/camNC/worker/index.ts so conditional WHERE catches concurrent writes.
    const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
    const updatedAt = new Date(nextMs).toISOString();

    if (existing) {
      const result = await db
        .prepare('UPDATE users SET settings = ?, updated_at = ? WHERE id = ? AND updated_at = ? RETURNING id')
        .bind(serialized, updatedAt, userId, existing.updated_at)
        .first<{ id: string }>();
      if (result) {
        return {
          updatedAt,
          changes: applied.changes,
          addedBits: applied.addedBits,
          settings: buildAppSettingsView(applied.envelope, { hasSavedSettings: true, updatedAt }),
        };
      }
    } else {
      const result = await db
        .prepare('INSERT INTO users (id, settings, name, email, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id')
        .bind(userId, serialized, '', '', updatedAt)
        .first<{ id: string }>();
      if (result) {
        return {
          updatedAt,
          changes: applied.changes,
          addedBits: applied.addedBits,
          settings: buildAppSettingsView(applied.envelope, { hasSavedSettings: true, updatedAt }),
        };
      }
    }
  }
  throw new Error('Settings were updated concurrently. Please retry.');
}
