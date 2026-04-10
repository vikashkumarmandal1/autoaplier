import { MongoClient, Db } from 'mongodb';
import { logger } from '../utils/logger';

let client: MongoClient | null = null;
let db: Db | null = null;

export async function connectDb(): Promise<Db> {
  if (db) return db;

  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017';
  const dbName = process.env.MONGODB_DB_NAME || 'autoappler';

  client = new MongoClient(uri);
  await client.connect();
  db = client.db(dbName);

  await ensureIndexes(db);
  logger.info(`Connected to MongoDB: ${dbName}`);
  return db;
}

async function ensureIndexes(database: Db): Promise<void> {
  // Queue collection indexes
  const queue = database.collection('queue');
  await queue.createIndex({ status: 1, createdAt: 1 });
  await queue.createIndex({ 'profile.profileUrl': 1 }, { unique: true });

  // Jobs collection indexes
  const jobs = database.collection('jobs');
  await jobs.createIndex({ companyName: 1, jobTitle: 1 });

  // Daily stats
  const stats = database.collection('daily_stats');
  await stats.createIndex({ date: 1 }, { unique: true });
}

export async function closeDb(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    db = null;
    logger.info('MongoDB connection closed');
  }
}

export function getDb(): Db {
  if (!db) throw new Error('Database not connected. Call connectDb() first.');
  return db;
}
