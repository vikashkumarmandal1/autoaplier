import { BrowserContext, Page } from 'playwright';
import { QueueItem } from '../types';
import { logger } from '../utils/logger';
import { humanPause, pagePause } from '../utils/delay';
import { checkForCaptcha } from '../scraper/linkedin';

type SendResult =
  | { success: true }
  | { success: false; reason: string; isCaptcha?: boolean; alreadyConnected?: boolean };

/**
 * Visits a LinkedIn profile and sends a personalized connection request.
 * Returns a result object describing the outcome.
 */
export async function sendConnectionRequest(
  context: BrowserContext,
  item: QueueItem
): Promise<SendResult> {
  const page = await context.newPage();

  try {
    logger.info(`Opening profile: ${item.profile.name} — ${item.profile.profileUrl}`);

    await page.goto(item.profile.profileUrl, {
      waitUntil: 'networkidle',
      timeout: 30000,
    });
    await pagePause();

    // Check for captcha / auth wall
    if (await checkForCaptcha(page)) {
      logger.warn('Captcha detected on profile page');
      return { success: false, reason: 'CAPTCHA', isCaptcha: true };
    }

    if (page.url().includes('/authwall') || page.url().includes('/login')) {
      return { success: false, reason: 'AUTH_WALL', isCaptcha: false };
    }

    // Check if already connected / pending
    const alreadyConnected = await isAlreadyConnected(page);
    if (alreadyConnected) {
      logger.info(`Already connected/pending with ${item.profile.name} — skipping`);
      return { success: false, reason: 'ALREADY_CONNECTED', alreadyConnected: true };
    }

    // Attempt to click Connect
    const connectClicked = await clickConnectButton(page);
    if (!connectClicked) {
      logger.warn(`Could not find Connect button for ${item.profile.name}`);
      return { success: false, reason: 'NO_CONNECT_BUTTON' };
    }

    await humanPause();

    // Handle the "How do you know X?" modal if it appears
    await dismissHowDoYouKnowModal(page);

    // Click "Add a note"
    const noteAdded = await clickAddNote(page);
    if (!noteAdded) {
      // Close dialog and send without note as fallback
      logger.warn(`Could not add note for ${item.profile.name} — sending without note`);
      await clickSendWithoutNote(page);
      return { success: true };
    }

    await humanPause();

    // Type the message
    await typeMessage(page, item.message);
    await humanPause();

    // Send
    await clickSend(page);
    await pagePause();

    // Verify sent
    if (await checkForCaptcha(page)) {
      return { success: false, reason: 'CAPTCHA_AFTER_SEND', isCaptcha: true };
    }

    logger.info(`Connection request sent to ${item.profile.name} at ${item.profile.company}`);
    return { success: true };
  } catch (err) {
    const msg = (err as Error).message;
    logger.error(`Error sending to ${item.profile.name}: ${msg}`);
    return { success: false, reason: msg };
  } finally {
    await page.close();
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function isAlreadyConnected(page: Page): Promise<boolean> {
  // Check for "Message" button (means already 1st degree)
  const messageBtn = await page.getByRole('button', { name: 'Message' }).first().isVisible().catch(() => false);
  if (messageBtn) return true;

  // Check for "Pending" state
  const pendingBtn = await page.getByRole('button', { name: /pending/i }).first().isVisible().catch(() => false);
  if (pendingBtn) return true;

  return false;
}

async function clickConnectButton(page: Page): Promise<boolean> {
  // Primary: direct Connect button on profile
  const directConnect = page.getByRole('button', { name: /^connect$/i });
  if (await directConnect.first().isVisible().catch(() => false)) {
    await directConnect.first().click();
    return true;
  }

  // Secondary: Connect inside "More" dropdown
  const moreBtn = page.getByRole('button', { name: /more/i }).first();
  if (await moreBtn.isVisible().catch(() => false)) {
    await moreBtn.click();
    await humanPause();

    const connectInDropdown = page.getByRole('menuitem', { name: /^connect$/i });
    if (await connectInDropdown.first().isVisible().catch(() => false)) {
      await connectInDropdown.first().click();
      return true;
    }

    // Close dropdown if connect not found
    await page.keyboard.press('Escape');
  }

  // Tertiary: aria-label match
  const ariaConnect = page.locator('[aria-label*="Connect"]').first();
  if (await ariaConnect.isVisible().catch(() => false)) {
    await ariaConnect.click();
    return true;
  }

  return false;
}

async function dismissHowDoYouKnowModal(page: Page): Promise<void> {
  // LinkedIn sometimes asks how you know the person — dismiss by selecting "Other"
  const modal = page.locator('[data-test-modal]').first();
  const isVisible = await modal.isVisible().catch(() => false);
  if (!isVisible) return;

  const otherOption = page.getByRole('radio', { name: /other/i });
  if (await otherOption.isVisible().catch(() => false)) {
    await otherOption.click();
    await humanPause();
    const connectBtn = page.getByRole('button', { name: /connect/i });
    await connectBtn.first().click();
    await humanPause();
  }
}

async function clickAddNote(page: Page): Promise<boolean> {
  const addNoteBtn = page.getByRole('button', { name: /add a note/i });
  if (await addNoteBtn.first().isVisible({ timeout: 5000 }).catch(() => false)) {
    await addNoteBtn.first().click();
    return true;
  }
  return false;
}

async function clickSendWithoutNote(page: Page): Promise<void> {
  const sendWithoutBtn = page.getByRole('button', { name: /send without a note/i });
  if (await sendWithoutBtn.first().isVisible().catch(() => false)) {
    await sendWithoutBtn.first().click();
  }
}

async function typeMessage(page: Page, message: string): Promise<void> {
  const textarea = page.getByRole('textbox', { name: /add a note/i }).or(
    page.locator('textarea[name="message"]')
  );
  await textarea.first().click();
  await humanPause();

  // Clear and type character-by-character for human-like behavior
  await textarea.first().fill('');
  // Type in chunks with small pauses
  const chunkSize = 20;
  for (let i = 0; i < message.length; i += chunkSize) {
    const chunk = message.slice(i, i + chunkSize);
    await textarea.first().type(chunk, { delay: 30 + Math.random() * 50 });
    if (Math.random() < 0.3) {
      // Occasional pause while typing
      await new Promise((r) => setTimeout(r, 200 + Math.random() * 400));
    }
  }
}

async function clickSend(page: Page): Promise<void> {
  const sendBtn = page
    .getByRole('button', { name: /^send$/i })
    .or(page.getByRole('button', { name: /send invitation/i }))
    .first();

  await sendBtn.waitFor({ state: 'visible', timeout: 10000 });
  await sendBtn.click();
}
