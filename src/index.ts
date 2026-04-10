import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { Browser, BrowserContext } from 'playwright';

import { connectDb, closeDb } from './queue/db';
import {
  enqueueItem,
  getPendingItems,
  getPendingCount,
  getRemainingCapacity,
  markSent,
  markFailed,
  markSkipped,
  getQueueStats,
} from './queue/queue';
import { scrapeProfilesForJob } from './scraper/linkedin';
import { generateMessagesForProfiles } from './generator/message';
import { launchBrowser, createContext, saveSession, ensureLoggedIn } from './automation/session';
import { sendConnectionRequest } from './automation/sender';
import { logger } from './utils/logger';
import { interRequestDelay, captchaPause, pagePause } from './utils/delay';
import { JobPosting, RunOptions } from './types';

// ── CLI args ─────────────────────────────────────────────────────────────────

function parseArgs(): RunOptions {
  const args = process.argv.slice(2);
  return {
    scrapeOnly: args.includes('--scrape-only'),
    sendOnly: args.includes('--send-only'),
    jobsFile: args.find((a) => a.startsWith('--jobs='))?.split('=')[1] || './jobs.json',
  };
}

// ── Job loading ───────────────────────────────────────────────────────────────

async function loadJobs(jobsFile: string): Promise<JobPosting[]> {
  const absPath = path.resolve(process.cwd(), jobsFile);
  if (!fs.existsSync(absPath)) {
    logger.warn(`jobs file not found: ${absPath}`);
    return [];
  }
  const raw = fs.readFileSync(absPath, 'utf-8');
  return JSON.parse(raw) as JobPosting[];
}

// ── Scraping phase ────────────────────────────────────────────────────────────

async function runScrapePhase(
  context: BrowserContext,
  jobs: JobPosting[]
): Promise<void> {
  const profilesPerCompany = parseInt(process.env.PROFILES_PER_COMPANY || '10', 10);
  let totalEnqueued = 0;

  for (const job of jobs) {
    logger.info(`\n─── Scraping: ${job.companyName} (${job.jobTitle}) ───`);

    try {
      const profiles = await scrapeProfilesForJob(context, job, profilesPerCompany);
      if (profiles.length === 0) {
        logger.warn(`No profiles found for ${job.companyName}`);
        continue;
      }

      // Generate messages for all profiles
      logger.info(`Generating messages for ${profiles.length} profiles...`);
      const messages = await generateMessagesForProfiles(profiles, job);

      // Enqueue each profile
      for (const profile of profiles) {
        const message = messages.get(profile.profileUrl);
        if (!message) continue;

        const enqueued = await enqueueItem(profile, message, job);
        if (enqueued) totalEnqueued++;
      }

      logger.info(`Enqueued ${profiles.length} profiles for ${job.companyName}`);
    } catch (err) {
      logger.error(`Failed to process job ${job.companyName}: ${(err as Error).message}`);
    }

    // Small pause between companies
    await pagePause();
  }

  logger.info(`\nScrape phase complete. Total new items enqueued: ${totalEnqueued}`);
  const stats = await getQueueStats();
  logger.info(`Queue stats: ${JSON.stringify(stats)}`);
}

// ── Sending phase ─────────────────────────────────────────────────────────────

async function runSendPhase(context: BrowserContext): Promise<void> {
  const remaining = await getRemainingCapacity();
  if (remaining <= 0) {
    logger.warn('Daily request cap reached. No requests will be sent today.');
    return;
  }

  const pending = await getPendingCount();
  logger.info(`\nSend phase starting. Pending: ${pending}, Daily remaining: ${remaining}`);

  let captchaConsecutiveCount = 0;
  let sentThisRun = 0;
  const batchSize = Math.min(remaining, 50);

  while (true) {
    const capacity = await getRemainingCapacity();
    if (capacity <= 0) {
      logger.info('Daily cap reached — stopping send phase.');
      break;
    }

    const items = await getPendingItems(Math.min(batchSize, capacity));
    if (items.length === 0) {
      logger.info('No more pending items in queue.');
      break;
    }

    for (const item of items) {
      const currentCapacity = await getRemainingCapacity();
      if (currentCapacity <= 0) {
        logger.info('Daily cap reached mid-batch — stopping.');
        break;
      }

      logger.info(`\n[${sentThisRun + 1}] Sending to: ${item.profile.name} (${item.profile.company})`);
      logger.info(`    Message (${item.message.length} chars): ${item.message.slice(0, 80)}...`);

      const result = await sendConnectionRequest(context, item);

      if (result.success) {
        await markSent(item._id!);
        sentThisRun++;
        captchaConsecutiveCount = 0;
        logger.info(`    ✓ Sent successfully (${sentThisRun} this run)`);

        // Save session periodically
        if (sentThisRun % 10 === 0) await saveSession(context);

        // Human-like delay between requests
        const delayMs = await getInterRequestDelayMs();
        logger.info(`    Waiting ${Math.round(delayMs / 1000)}s before next request...`);
        await new Promise((r) => setTimeout(r, delayMs));
      } else if (result.alreadyConnected) {
        await markSkipped(item._id!, result.reason);
        logger.info(`    → Skipped (${result.reason})`);
      } else if (result.isCaptcha) {
        await markFailed(item._id!, result.reason);
        captchaConsecutiveCount++;

        if (captchaConsecutiveCount >= 2) {
          logger.warn(`\n⚠ Multiple captchas detected. Pausing for 30 minutes...`);
          await captchaPause();
          captchaConsecutiveCount = 0;
        } else {
          logger.warn('    Captcha hit — pausing 5 minutes...');
          await new Promise((r) => setTimeout(r, 5 * 60 * 1000));
        }
      } else {
        await markFailed(item._id!, result.reason);
        logger.warn(`    ✗ Failed: ${result.reason}`);
        // Short pause after failure before continuing
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  const finalStats = await getQueueStats();
  logger.info(`\nSend phase complete. Sent this run: ${sentThisRun}`);
  logger.info(`Queue stats: ${JSON.stringify(finalStats)}`);
}

async function getInterRequestDelayMs(): Promise<number> {
  const min = parseInt(process.env.MIN_DELAY_MS || '120000', 10);
  const max = parseInt(process.env.MAX_DELAY_MS || '300000', 10);
  const base = Math.random() * (max - min) + min;
  const jitter = base * 0.1 * (Math.random() * 2 - 1);
  return Math.floor(base + jitter);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const opts = parseArgs();
  logger.info('='.repeat(60));
  logger.info('AutoAppler — LinkedIn Connection Request Automation');
  logger.info('='.repeat(60));
  logger.info(`Mode: ${opts.scrapeOnly ? 'scrape-only' : opts.sendOnly ? 'send-only' : 'full'}`);

  // Connect to MongoDB
  await connectDb();

  // Launch browser
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  try {
    browser = await launchBrowser();
    context = await createContext(browser);

    // Ensure LinkedIn session
    const loggedIn = await ensureLoggedIn(context);
    if (!loggedIn) {
      logger.error('Could not establish LinkedIn session. Exiting.');
      process.exit(1);
    }

    // ── Scrape phase ──
    if (!opts.sendOnly) {
      const jobs = await loadJobs(opts.jobsFile);
      if (jobs.length === 0) {
        logger.warn(`No jobs loaded from ${opts.jobsFile}`);
      } else {
        logger.info(`Loaded ${jobs.length} job posting(s)`);
        await runScrapePhase(context, jobs);
      }
    }

    // ── Send phase ──
    if (!opts.scrapeOnly) {
      await runSendPhase(context);
    }

    // Save final session state
    await saveSession(context);
  } finally {
    if (context) await context.close();
    if (browser) await browser.close();
    await closeDb();
    logger.info('AutoAppler finished.');
  }
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  logger.info('\nShutdown signal received — cleaning up...');
  await closeDb();
  process.exit(0);
});

process.on('unhandledRejection', (reason) => {
  logger.error(`Unhandled rejection: ${String(reason)}`);
});

main().catch((err) => {
  logger.error(`Fatal error: ${(err as Error).message}`);
  process.exit(1);
});
