import { ClientSession, Collection, Filter, FindOptions, IndexDescription, OptionalUnlessRequiredId, UpdateFilter } from 'mongodb';
import { MongoService } from './mongo';
import { AppError, NotFound } from './errors';

export interface TenantDoc {
  _id: string;
  workspaceId: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

type NewDoc<T extends TenantDoc> = Omit<T, 'workspaceId' | 'version' | 'createdAt' | 'updatedAt'> & Partial<Pick<T, 'createdAt'>>;

/**
 * Every read and write is scoped by workspaceId, which comes from the verified request, never the body.
 * Updates use optimistic concurrency: pass the version the client last saw, and a stale write returns 409.
 */
export class TenantRepository<T extends TenantDoc> {
  readonly col: Collection<T>;

  constructor(protected readonly mongo: MongoService, readonly name: string, private readonly label = name) {
    this.col = mongo.collection<T>(name);
  }

  async ensureIndexes(extra: IndexDescription[] = []): Promise<void> {
    await this.col.createIndexes([{ key: { workspaceId: 1, createdAt: -1 } }, ...extra]);
  }

  private scope(workspaceId: string, filter: Filter<T> = {}): Filter<T> {
    if (!workspaceId) throw new Error('workspaceId is required');
    if ('workspaceId' in (filter as object)) throw new Error('Do not pass workspaceId inside filters; it is applied by the repository.');
    return { ...filter, workspaceId } as Filter<T>;
  }

  find(workspaceId: string, filter: Filter<T> = {}, options: FindOptions = {}, session?: ClientSession): Promise<T[]> {
    return this.col.find(this.scope(workspaceId, filter), { ...options, session }).toArray() as Promise<T[]>;
  }

  count(workspaceId: string, filter: Filter<T> = {}): Promise<number> {
    return this.col.countDocuments(this.scope(workspaceId, filter));
  }

  findOne(workspaceId: string, filter: Filter<T>, session?: ClientSession): Promise<T | null> {
    return this.col.findOne(this.scope(workspaceId, filter), { session }) as Promise<T | null>;
  }

  async get(workspaceId: string, id: string, session?: ClientSession): Promise<T> {
    const doc = await this.findOne(workspaceId, { _id: id } as Filter<T>, session);
    if (!doc) throw NotFound(this.label);
    return doc;
  }

  async insert(workspaceId: string, doc: NewDoc<T>, session?: ClientSession): Promise<T> {
    const now = new Date();
    const full = { createdAt: now, ...doc, workspaceId, version: 1, updatedAt: now } as unknown as T;
    await this.col.insertOne(full as OptionalUnlessRequiredId<T>, { session });
    return full;
  }

  /**
   * Applies `set` (and optional extra operators) if the stored version still equals expectedVersion.
   * Pass expectedVersion = undefined only for server-side transitions that must not be rejected by concurrent user edits.
   */
  async update(workspaceId: string, id: string, expectedVersion: number | undefined, set: Partial<T>, session?: ClientSession, extra: UpdateFilter<T> = {}, guard: Filter<T> = {}): Promise<T> {
    const filter = this.scope(workspaceId, { ...guard, _id: id, ...(expectedVersion !== undefined ? { version: expectedVersion } : {}) } as Filter<T>);
    const { workspaceId: _w, _id: _i, version: _v, createdAt: _c, ...safeSet } = set as any;
    const res = await this.col.findOneAndUpdate(
      filter,
      { ...extra, $set: { ...(extra as any).$set, ...safeSet, updatedAt: new Date() }, $inc: { ...(extra as any).$inc, version: 1 } } as UpdateFilter<T>,
      { returnDocument: 'after', session }
    );
    if (res) return res as T;
    const current = await this.findOne(workspaceId, { _id: id } as Filter<T>, session);
    if (!current) throw NotFound(this.label);
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      throw new AppError(409, 'version_conflict', `${this.label} was changed by someone else. Reload and try again.`, { currentVersion: current.version });
    }
    throw new AppError(409, 'invalid_state', `${this.label} cannot be changed in its current state.`);
  }

  async delete(workspaceId: string, id: string, session?: ClientSession): Promise<void> {
    const r = await this.col.deleteOne(this.scope(workspaceId, { _id: id } as Filter<T>), { session });
    if (!r.deletedCount) throw NotFound(this.label);
  }
}
