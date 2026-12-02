import { Collection, Db, Document, MongoClient, ClientSession } from 'mongodb';
import { AppConfig } from './config';
import { logger } from './logger';

export const MONGO = Symbol('MONGO');

/** One client per service. Each service owns its database; no service reads another service's database. */
export class MongoService {
  readonly client: MongoClient;
  db!: Db;

  constructor(private readonly cfg: AppConfig) {
    this.client = new MongoClient(cfg.mongoUri, {
      appName: `marlytics-${cfg.service}`,
      maxPoolSize: 20,
      minPoolSize: 1,
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
      retryWrites: true,
      retryReads: true,
      writeConcern: { w: 'majority' },
      readConcern: { level: 'majority' }
    });
  }

  async connect(): Promise<this> {
    await this.client.connect();
    this.db = this.client.db(this.cfg.dbName);
    logger().info({ db: this.cfg.dbName }, 'mongo connected');
    return this;
  }

  collection<T extends Document>(name: string): Collection<T> {
    return this.db.collection<T>(name);
  }

  dbNamed(name: string): Db {
    return this.client.db(name);
  }

  /** Runs fn in a multi-document transaction with automatic retry on transient errors (needs a replica set). */
  async withTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.client.startSession();
    try {
      let result: T | undefined;
      await session.withTransaction(async () => { result = await fn(session); }, {
        readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary'
      });
      return result as T;
    } finally {
      await session.endSession();
    }
  }

  async ping(): Promise<boolean> {
    try { await this.db.command({ ping: 1 }); return true; } catch { return false; }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
