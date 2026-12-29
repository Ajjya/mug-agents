import type { Db } from 'mongodb';
import { COLLECTIONS } from '../mongo/indexes.js';

/**
 * M9: small switches of the intake that outlive a process, in `intake_settings` (one document per key). Values are
 * plain strings: `mail.enabled` is "true" once the organiser has read the first report and turned the pass on. (The
 * daily loop's own state, including when it last told you something, is a FILE: it must work with Mongo down.)
 */
export interface IntakeSettings {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
}

export const SETTING = {
  mailEnabled: 'mail.enabled',
  /** "true": each daily run also sends a short digest to Telegram (npm run daily -- digest on|off). Off when unset. */
  dailyDigest: 'daily.digest',
} as const;

export class MongoIntakeSettings implements IntakeSettings {
  constructor(private readonly db: Db) {}
  private get col() {
    return this.db.collection<{ key: string; value: string; updatedAt: Date }>(
      COLLECTIONS.intakeSettings,
    );
  }
  async get(key: string): Promise<string | undefined> {
    return (await this.col.findOne({ key }))?.value;
  }
  async set(key: string, value: string): Promise<void> {
    await this.col.updateOne({ key }, { $set: { value, updatedAt: new Date() } }, { upsert: true });
  }
}

export class InMemoryIntakeSettings implements IntakeSettings {
  readonly values = new Map<string, string>();
  get(key: string): Promise<string | undefined> {
    return Promise.resolve(this.values.get(key));
  }
  set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }
}
