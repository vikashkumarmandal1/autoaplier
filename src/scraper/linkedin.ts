import { Browser, BrowserContext, Page } from 'playwright';
import { LinkedInProfile, JobPosting } from '../types';
import { logger } from '../utils/logger';
import { humanPause, pagePause } from '../utils/delay';

// Role keywords that indicate relevant people to contact
const TARGET_ROLES = [
  'recruiter',
  'talent acquisition',
  'hiring manager',
  'engineering manager',
  'hr',
  'human resources',
  'software engineer',
  'senior engineer',
  'staff engineer',
  'tech lead',
  'director of engineering',
  'head of engineering',
];

function buildSearchUrl(companyName: string, jobTitle: string): string {
  const roleKeywords = extractRoleKeywords(jobTitle);
  const query = encodeURIComponent(`${roleKeywords} ${companyName}`);
  return `https://www.linkedin.com/search/results/people/?keywords=${query}&origin=GLOBAL_SEARCH_HEADER`;
}

function extractRoleKeywords(jobTitle: string): string {
  // Simplify job title to core keywords for better search results
  const keywords = jobTitle
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(' ')
    .filter((w) => w.length > 2 && !['and', 'the', 'for', 'with'].includes(w))
    .slice(0, 3)
    .join(' ');
  return keywords;
}

function isRelevantProfile(title: string, companyName: string): boolean {
  const normalizedTitle = title.toLowerCase();
  const normalizedCompany = companyName.toLowerCase();

  // Must be at the target company (loose match)
  const companyWords = normalizedCompany.split(/\s+/).filter((w) => w.length > 2);
  const isAtCompany = companyWords.some((word) =>
    normalizedTitle.includes(word) || true // We'll trust the search results
  );

  // Check if title is relevant
  const isRelevantRole = TARGET_ROLES.some((role) => normalizedTitle.includes(role));

  return isAtCompany && isRelevantRole;
}

export async function scrapeProfilesForJob(
  context: BrowserContext,
  job: JobPosting,
  maxProfiles = 10
): Promise<LinkedInProfile[]> {
  const page = await context.newPage();
  const profiles: LinkedInProfile[] = [];

  try {
    logger.info(`Scraping profiles for: ${job.companyName} — ${job.jobTitle}`);

    // Strategy 1: Search for recruiters/hiring managers at the company
    const recruiterProfiles = await searchLinkedIn(
      page,
      job.companyName,
      'recruiter OR "talent acquisition" OR "hiring manager"',
      job,
      Math.ceil(maxProfiles / 2)
    );
    profiles.push(...recruiterProfiles);

    if (profiles.length < maxProfiles) {
      // Strategy 2: Search for engineers with similar roles
      const engineerProfiles = await searchLinkedIn(
        page,
        job.companyName,
        extractRoleKeywords(job.jobTitle),
        job,
        maxProfiles - profiles.length
      );
      // Deduplicate by URL
      const existingUrls = new Set(profiles.map((p) => p.profileUrl));
      for (const p of engineerProfiles) {
        if (!existingUrls.has(p.profileUrl)) {
          profiles.push(p);
          existingUrls.add(p.profileUrl);
        }
      }
    }

    logger.info(`Found ${profiles.length} profiles for ${job.companyName}`);
    return profiles.slice(0, maxProfiles);
  } catch (err) {
    logger.error(`Error scraping profiles for ${job.companyName}: ${(err as Error).message}`);
    return profiles;
  } finally {
    await page.close();
  }
}

async function searchLinkedIn(
  page: Page,
  companyName: string,
  roleQuery: string,
  job: JobPosting,
  limit: number
): Promise<LinkedInProfile[]> {
  const profiles: LinkedInProfile[] = [];
  const query = encodeURIComponent(`${roleQuery} ${companyName}`);
  const url = `https://www.linkedin.com/search/results/people/?keywords=${query}&origin=GLOBAL_SEARCH_HEADER`;

  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    await pagePause();

    // Check for auth wall
    if (page.url().includes('/login') || page.url().includes('/authwall')) {
      logger.warn('Hit LinkedIn auth wall during scraping — session may be expired');
      throw new Error('AUTH_WALL');
    }

    // Wait for search results
    const resultsSelector = '[data-view-name="search-entity-result-universal-template"]';
    await page.waitForSelector(resultsSelector, { timeout: 15000 }).catch(() => {
      logger.warn(`No search results found for: ${roleQuery} at ${companyName}`);
    });

    const resultCards = await page.$$(resultsSelector);
    logger.debug(`Found ${resultCards.length} result cards for query: "${roleQuery} ${companyName}"`);

    for (const card of resultCards.slice(0, limit * 2)) {
      try {
        const profile = await extractProfileFromCard(card, job.companyName, job);
        if (profile) profiles.push(profile);
        if (profiles.length >= limit) break;
      } catch (err) {
        logger.debug(`Failed to extract profile card: ${(err as Error).message}`);
      }
      await humanPause();
    }
  } catch (err) {
    if ((err as Error).message !== 'AUTH_WALL') {
      logger.error(`Search failed for "${roleQuery} ${companyName}": ${(err as Error).message}`);
    } else {
      throw err;
    }
  }

  return profiles;
}

async function extractProfileFromCard(
  card: Awaited<ReturnType<Page['$']>>,
  companyName: string,
  job: JobPosting
): Promise<LinkedInProfile | null> {
  if (!card) return null;

  // Extract name — LinkedIn uses <span aria-hidden="true"> inside the name link
  const nameEl = await card.$('span[aria-hidden="true"]');
  const name = (await nameEl?.textContent())?.trim() ?? '';
  if (!name || name === 'LinkedIn Member') return null;

  // Extract profile URL
  const linkEl = await card.$('a[href*="/in/"]');
  const href = await linkEl?.getAttribute('href');
  if (!href) return null;
  const profileUrl = href.split('?')[0]; // strip tracking params

  // Extract job title / subtitle
  const subtitleEl = await card.$('.entity-result__primary-subtitle');
  const jobTitle = (await subtitleEl?.textContent())?.trim() ?? '';

  // Extract company from the secondary subtitle
  const secondaryEl = await card.$('.entity-result__secondary-subtitle');
  const company = (await secondaryEl?.textContent())?.trim() ?? companyName;

  if (!profileUrl.includes('/in/')) return null;

  return {
    name,
    profileUrl: `https://www.linkedin.com${profileUrl}`,
    jobTitle,
    company,
    sourceJobId: job._id,
  };
}

export async function checkForCaptcha(page: Page): Promise<boolean> {
  const url = page.url();
  if (url.includes('/checkpoint/') || url.includes('/challenge/')) return true;

  const captchaIndicators = [
    'text=Let\'s do a quick security check',
    'text=Please complete the security check',
    '[data-test-id="captcha-internal"]',
    'iframe[title*="security"]',
  ];

  for (const selector of captchaIndicators) {
    const el = await page.$(selector).catch(() => null);
    if (el) return true;
  }

  return false;
}
