import { Browser, BrowserContext, chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger';
import { humanPause, pagePause } from '../utils/delay';

function getSessionPath(): string {
  const sessionFile = process.env.SESSION_FILE || './session/linkedin_session.json';
  return path.resolve(process.cwd(), sessionFile);
}

export async function launchBrowser(): Promise<Browser> {
  return chromium.launch({
    headless: false, // Keep visible to handle captchas manually if needed
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
    ],
  });
}

export async function createContext(browser: Browser): Promise<BrowserContext> {
  const sessionPath = getSessionPath();
  const sessionDir = path.dirname(sessionPath);

  if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
  }

  const contextOptions = {
    viewport: { width: 1440, height: 900 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    locale: 'en-US',
    timezoneId: 'America/New_York',
    // Load saved session if it exists
    storageState: fs.existsSync(sessionPath) ? sessionPath : undefined,
  };

  const context = await browser.newContext(contextOptions);

  // Mask automation signals
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    // @ts-ignore
    window.chrome = { runtime: {} };
  });

  return context;
}

export async function saveSession(context: BrowserContext): Promise<void> {
  const sessionPath = getSessionPath();
  await context.storageState({ path: sessionPath });
  logger.info(`Session saved to ${sessionPath}`);
}

export async function ensureLoggedIn(context: BrowserContext): Promise<boolean> {
  const page = await context.newPage();
  try {
    await page.goto('https://www.linkedin.com/feed/', {
      waitUntil: 'networkidle',
      timeout: 30000,
    });
    await pagePause();

    const currentUrl = page.url();

    // Already logged in
    if (currentUrl.includes('/feed') || currentUrl.includes('/mynetwork')) {
      logger.info('LinkedIn session is active');
      await page.close();
      return true;
    }

    // Need to log in
    logger.info('No active session — performing login...');
    const success = await performLogin(page);
    if (success) {
      await saveSession(context);
    }
    await page.close();
    return success;
  } catch (err) {
    logger.error(`Session check failed: ${(err as Error).message}`);
    await page.close();
    return false;
  }
}

async function performLogin(page: ReturnType<BrowserContext['newPage'] extends () => Promise<infer T> ? () => Promise<T> : never>): Promise<boolean> {
  const email = process.env.LINKEDIN_EMAIL;
  const password = process.env.LINKEDIN_PASSWORD;

  if (!email || !password) {
    logger.error('LINKEDIN_EMAIL and LINKEDIN_PASSWORD must be set in .env');
    return false;
  }

  try {
    await page.goto('https://www.linkedin.com/login', { waitUntil: 'networkidle' });
    await humanPause();

    // Fill email
    await page.fill('#username', email);
    await humanPause();

    // Fill password
    await page.fill('#password', password);
    await humanPause();

    // Click sign in
    await page.click('[data-litms-control-urn="login-submit"]');
    await page.waitForNavigation({ waitUntil: 'networkidle', timeout: 30000 });
    await pagePause();

    const url = page.url();
    if (url.includes('/feed') || url.includes('/mynetwork')) {
      logger.info('Login successful');
      return true;
    }

    if (url.includes('/checkpoint') || url.includes('/challenge')) {
      logger.warn('Login requires manual verification (2FA / captcha). Please complete it in the browser window...');
      // Wait up to 2 minutes for manual intervention
      await page.waitForNavigation({ waitUntil: 'networkidle', timeout: 120000 });
      const afterUrl = page.url();
      if (afterUrl.includes('/feed') || afterUrl.includes('/mynetwork')) {
        logger.info('Manual verification completed — login successful');
        return true;
      }
    }

    logger.error(`Login failed — ended at: ${url}`);
    return false;
  } catch (err) {
    logger.error(`Login error: ${(err as Error).message}`);
    return false;
  }
}
