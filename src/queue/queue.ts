import { Collection, ObjectId } from 'mongodb';
import { getDb } from './db';
import { QueueItem, QueueStatus, DailyStats, LinkedInProfile, JobPosting } from '../types';
import { logger } from '../utils/logger';

function getQueueCollection(): Collection<QueueItem> {
  return getDb().collection<QueueItem>('queue');
}

function getStatsCollection(): Collection<DailyStats> {
  return getDb().collection<DailyStats>('daily_stats');
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

// ── Insertion ────────────────────────────────────────────────────────────────

export async function enqueueItem(
  profile: LinkedInProfile,
  message: string,
  jobPosting: JobPosting
): Promise<boolean> {
  const col = getQueueCollection();
  try {
    await col.insertOne({
      profile,
      message,
      status: 'pending',
      jobPosting,
      createdAt: new Date(),
      retryCount: 0,
    });
    return true;
  } catch (err: unknown) {
    // Duplicate key = profile already queued, skip silently
    if ((err as { code?: number }).code === 11000) {
      logger.debug(`Profile already in queue: ${profile.profileUrl}`);
      return false;
    }
    throw err;
  }
}

// ── Retrieval ────────────────────────────────────────────────────────────────

export async function getPendingItems(limit = 50): Promise<QueueItem[]> {
  return getQueueCollection()
    .find({ status: { $in: ['pending', 'failed'] }, retryCount: { $lt: 3 } })
    .sort({ createdAt: 1 })
    .limit(limit)
    .toArray();
}

export async function getPendingCount(): Promise<number> {
  return getQueueCollection().countDocuments({
    status: { $in: ['pending', 'failed'] },
    retryCount: { $lt: 3 },
  });
}

// ── Status updates ───────────────────────────────────────────────────────────

export async function markSent(id: ObjectId): Promise<void> {
  await getQueueCollection().updateOne(
    { _id: id },
    { $set: { status: 'sent' as QueueStatus, sentAt: new Date() } }
  );
  await incrementDailyStat('sentCount');
}

export async function markFailed(id: ObjectId, reason: string): Promise<void> {
  await getQueueCollection().updateOne(
    { _id: id },
    {
      $set: { status: 'failed' as QueueStatus, failedAt: new Date(), failReason: reason },
      $inc: { retryCount: 1 },
    }
  );
  await incrementDailyStat('failedCount');
}

export async function markSkipped(id: ObjectId, reason: string): Promise<void> {
  await getQueueCollection().updateOne(
    { _id: id },
    { $set: { status: 'skipped' as QueueStatus, failReason: reason } }
  );
}

// ── Daily stats & rate limiting ──────────────────────────────────────────────

async function incrementDailyStat(field: 'sentCount' | 'failedCount'): Promise<void> {
  const date = todayKey();
  await getStatsCollection().updateOne(
    { date },
    {
      $inc: { [field]: 1 },
      $set: { lastUpdated: new Date() },
      $setOnInsert: { sentCount: 0, failedCount: 0 },
    },
    { upsert: true }
  );
}

export async function getTodaySentCount(): Promise<number> {
  const stats = await getStatsCollection().findOne({ date: todayKey() });
  return stats?.sentCount ?? 0;
}

export async function getRemainingCapacity(): Promise<number> {
  const cap = parseInt(process.env.DAILY_REQUEST_CAP || '200', 10);
  const sent = await getTodaySentCount();
  return Math.max(0, cap - sent);
}

// ── Job deduplication ────────────────────────────────────────────────────────

export async function isProfileAlreadyQueued(profileUrl: string): Promise<boolean> {
  const count = await getQueueCollection().countDocuments({ 'profile.profileUrl': profileUrl });
  return count > 0;
}

export async function getQueueStats(): Promise<Record<string, number>> {
  const pipeline = [
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ];
  const results = await getQueueCollection().aggregate(pipeline).toArray();
  return results.reduce((acc, r) => ({ ...acc, [r._id as string]: r.count as number }), {});
}
