import { ObjectId } from 'mongodb';

export interface JobPosting {
  _id?: ObjectId;
  companyName: string;
  jobTitle: string;
  jobUrl: string;
  scrapedAt?: Date;
}

export interface LinkedInProfile {
  name: string;
  profileUrl: string;
  jobTitle: string;
  company: string;
  sourceJobId?: ObjectId;
}

export type QueueStatus = 'pending' | 'sent' | 'failed' | 'skipped';

export interface QueueItem {
  _id?: ObjectId;
  profile: LinkedInProfile;
  message: string;
  status: QueueStatus;
  jobPosting: JobPosting;
  createdAt: Date;
  sentAt?: Date;
  failedAt?: Date;
  failReason?: string;
  retryCount: number;
}

export interface DailyStats {
  _id?: ObjectId;
  date: string; // YYYY-MM-DD
  sentCount: number;
  failedCount: number;
  lastUpdated: Date;
}

export interface RunOptions {
  scrapeOnly: boolean;
  sendOnly: boolean;
  jobsFile: string;
}
