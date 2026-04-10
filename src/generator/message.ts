import Anthropic from '@anthropic-ai/sdk';
import { LinkedInProfile, JobPosting } from '../types';
import { logger } from '../utils/logger';

let client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!client) {
    client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return client;
}

const MAX_CHARS = 300;

/**
 * Generates a personalized LinkedIn connection request message under 300 characters.
 * Falls back to a template if the API call fails.
 */
export async function generateConnectionMessage(
  profile: LinkedInProfile,
  job: JobPosting
): Promise<string> {
  const yourName = process.env.YOUR_NAME || 'a fellow professional';
  const yourBackground = process.env.YOUR_BACKGROUND || 'software engineer';

  const prompt = `Generate a personalized LinkedIn connection request message.

Recipient: ${profile.name}, ${profile.jobTitle} at ${profile.company}
Job I'm applying for: ${job.jobTitle} at ${job.companyName}
Job URL: ${job.jobUrl}
My background: ${yourBackground}
My name: ${yourName}

Requirements:
- Strictly under 300 characters (LinkedIn limit) — this is critical
- Warm, genuine, NOT salesy or generic
- Mention their role briefly to show you noticed them specifically
- Reference the specific job title you're applying to
- End with a soft ask (e.g., "Would love to connect!")
- NO emojis, NO exclamation spam
- First person, conversational tone
- Output ONLY the message text, nothing else`;

  try {
    const response = await getClient().messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 150,
      messages: [{ role: 'user', content: prompt }],
    });

    const text = (response.content[0] as { type: string; text: string }).text.trim();

    // Enforce hard character limit
    const message = enforceLimit(text, profile, job, yourName);
    logger.debug(`Generated message (${message.length} chars) for ${profile.name}`);
    return message;
  } catch (err) {
    logger.warn(`Claude API error for ${profile.name}, using fallback: ${(err as Error).message}`);
    return buildFallbackMessage(profile, job, yourName);
  }
}

function enforceLimit(
  text: string,
  profile: LinkedInProfile,
  job: JobPosting,
  yourName: string
): string {
  if (text.length <= MAX_CHARS) return text;

  // Try truncating at last sentence boundary before limit
  const truncated = text.slice(0, MAX_CHARS - 1);
  const lastPeriod = Math.max(
    truncated.lastIndexOf('. '),
    truncated.lastIndexOf('! '),
    truncated.lastIndexOf('? ')
  );

  if (lastPeriod > MAX_CHARS * 0.6) {
    return truncated.slice(0, lastPeriod + 1).trim();
  }

  // Hard fallback to template
  return buildFallbackMessage(profile, job, yourName);
}

function buildFallbackMessage(
  profile: LinkedInProfile,
  job: JobPosting,
  yourName: string
): string {
  const firstName = profile.name.split(' ')[0];
  const shortRole = profile.jobTitle.split(' ').slice(0, 3).join(' ');
  const shortJob = job.jobTitle.split(' ').slice(0, 4).join(' ');

  const variants = [
    `Hi ${firstName}, I noticed you're a ${shortRole} at ${job.companyName}. I applied for the ${shortJob} role there and would love to connect with someone on the team. Would appreciate any insight!`,
    `Hi ${firstName}, I'm ${yourName} — currently applying for the ${shortJob} position at ${job.companyName}. Would love to connect and learn more about the team. Thanks!`,
    `Hi ${firstName}, came across your profile while exploring ${job.companyName}. I'm applying for a ${shortJob} role and would love to connect. Any insights would be hugely appreciated!`,
  ];

  // Pick the shortest variant that fits
  for (const v of variants) {
    if (v.length <= MAX_CHARS) return v;
  }

  // Last resort — minimal template
  return `Hi ${firstName}, I'm applying for a ${shortJob} role at ${job.companyName} and would love to connect. Thanks!`.slice(
    0,
    MAX_CHARS
  );
}

/**
 * Batch generate messages for multiple profiles. Returns map of profileUrl → message.
 */
export async function generateMessagesForProfiles(
  profiles: LinkedInProfile[],
  job: JobPosting
): Promise<Map<string, string>> {
  const result = new Map<string, string>();

  for (const profile of profiles) {
    try {
      const message = await generateConnectionMessage(profile, job);
      result.set(profile.profileUrl, message);
    } catch (err) {
      logger.error(`Failed to generate message for ${profile.name}: ${(err as Error).message}`);
      result.set(profile.profileUrl, buildFallbackMessage(profile, job, process.env.YOUR_NAME || ''));
    }
    // Small pause between API calls to avoid rate limiting
    await new Promise((r) => setTimeout(r, 200));
  }

  return result;
}
