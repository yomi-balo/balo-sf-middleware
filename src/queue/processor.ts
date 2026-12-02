import type { Job } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import type { SfForwardJob } from './client.js';
import { redis, getAESTDate, STATS_TTL } from './client.js';
import { getToken, refreshToken } from '../sf/token.js';
import { postError } from '../notifications/slack.js';
import { logger } from '../logger.js';

// Strip invisible Unicode characters that Bubble sometimes embeds in text fields.
// These break Salesforce Apex parsers (especially date fields).
const INVISIBLE_CHARS = /[\u200B\u200C\u200D\u200E\u200F\uFEFF\u00AD\u2060\u2028\u2029]/g;

// Strip base64-encoded images from rich text fields. Bubble embeds inline images as
// data URIs which balloon payload size and break SF field length limits.
const BASE64_IMG = /data:image\/[a-zA-Z+]+;base64,[A-Za-z0-9+/=\s]+/g;

// Strip Bubble rich text formatting tags. Bubble's rich text editor wraps content in
// bracket-style markup that SF stores verbatim and renders unreadable:
//   [h2]...[/h2]  [b]...[/b]  [li indent=0 align=left]  [highlight=rgba(0,0,0,0)]
// Matches [tag], [/tag], [tag attr=val ...] — anything not starting with a letter is left alone.
const BUBBLE_RICH_TEXT = /\[\/?[a-zA-Z][a-zA-Z0-9]*(?:[ =][^\]]*)?\]/g;

// SF field length limits (applied per-key after string cleaning).
const SF_FIELD_LIMITS: Record<string, number> = {
  Name: 120,
};

// Route labels used to scope route-specific payload transforms below.
const ROUTE_CASE_OPPORTUNITY = 'PATCH /crm/opportunity/case/:id';
const ROUTE_CONSULTATION = 'PATCH /crm/consultation/:id';

// Title-case the first letter (Bubble sends slugs like "ongoing", SF picklist expects "Ongoing").
function capitalize(s: string): string {
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

// Case Opportunity payload normalization: applied to bring Bubble real-time payloads
// in line with what the Python transformer produces.
function transformCaseOpportunityPayload(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };

  // Field key rename: Type_Of_Support__c → Type_of_Support__c (lowercase "of")
  if ('Type_Of_Support__c' in out && !('Type_of_Support__c' in out)) {
    out.Type_of_Support__c = out.Type_Of_Support__c;
    delete out.Type_Of_Support__c;
  }

  // StageName: Bubble may send slug ("ongoing"); SF picklist needs Title-case ("Ongoing")
  if (typeof out.StageName === 'string') {
    out.StageName = capitalize(out.StageName);
  }

  return out;
}

// Consultation payload normalization.
function transformConsultationPayload(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };

  // SF requires true/false (not null) for Participants_Present__c. Coerce null → false
  // (Bubble only computes "Summary Present" for completed meetings; missed/cancelled = false).
  if (out.Participants_Present__c === null || out.Participants_Present__c === undefined) {
    out.Participants_Present__c = false;
  }

  return out;
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(INVISIBLE_CHARS, '')
      .replace(BASE64_IMG, '<image>')
      .replace(BUBBLE_RICH_TEXT, '');
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue);
  }
  if (value !== null && typeof value === 'object') {
    return sanitizePayload(value as Record<string, unknown>);
  }
  return value;
}

function sanitizePayload(obj: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    let sanitized = sanitizeValue(val);
    // Apply per-field length limits
    if (typeof sanitized === 'string' && SF_FIELD_LIMITS[key]) {
      sanitized = sanitized.substring(0, SF_FIELD_LIMITS[key]);
    }
    cleaned[key] = sanitized;
  }
  return cleaned;
}

interface SfCallResult {
  status: number;
  body: unknown;
  durationMs: number;
}

async function callSalesforce(
  token: string,
  method: string,
  path: string,
  body: Record<string, unknown>,
): Promise<SfCallResult> {
  const start = Date.now();
  const res = await fetch(`${process.env.SF_BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });

  let resBody: unknown;
  const text = await res.text();
  try {
    resBody = JSON.parse(text);
  } catch {
    resBody = text;
  }

  return { status: res.status, body: resBody, durationMs: Date.now() - start };
}

// Test/internal emails that should never reach Salesforce
const BLOCKED_EMAIL_PATTERNS = [
  '@revido.io',
  'ylinkz',
  'yomi@getbalo.com',
];

function isBlockedEmail(body: Record<string, unknown>): boolean {
  const email = typeof body.email === 'string' ? body.email.toLowerCase() : '';
  if (!email) return false;
  return BLOCKED_EMAIL_PATTERNS.some((p) => email.includes(p));
}

export async function processSfForward(job: Job<SfForwardJob>): Promise<void> {
  const { route, sfMethod, sfPath, body: rawBody, enqueuedAt } = job.data;
  let body = sanitizePayload(rawBody);

  // Route-specific payload normalization (mirrors Python transformer output)
  if (route === ROUTE_CASE_OPPORTUNITY) {
    body = transformCaseOpportunityPayload(body);
  } else if (route === ROUTE_CONSULTATION) {
    body = transformConsultationPayload(body);
  }

  // Drop test/internal accounts before they reach Salesforce
  if (isBlockedEmail(body)) {
    logger.info({
      event: 'sf_forward_skipped',
      reason: 'blocked_email',
      email: body.email,
      route,
      jobId: job.id,
    });
    return;
  }

  // 1. Get token
  let token = await getToken(redis);

  // 2. Make SF call
  let result = await callSalesforce(token, sfMethod, sfPath, body);

  // 3. Handle 401 — refresh token once and retry within the same attempt
  if (result.status === 401) {
    token = await refreshToken(redis);
    result = await callSalesforce(token, sfMethod, sfPath, body);
  }

  const processedAt = new Date().toISOString();

  // 4. Handle 2xx — success
  if (result.status >= 200 && result.status < 300) {
    logger.info({
      event: 'sf_forward_success',
      route,
      sfPath,
      sfStatus: result.status,
      attempt: job.attemptsMade + 1,
      durationMs: result.durationMs,
      jobId: job.id,
      enqueuedAt,
      processedAt,
    });

    // Increment stats with TTL
    const date = getAESTDate();
    const pipeline = redis.pipeline();
    const successKey = `sf:stats:${date}:success`;
    const routeKey = `sf:stats:${date}:route:${route}`;
    pipeline.incr(successKey);
    pipeline.expire(successKey, STATS_TTL);
    pipeline.incr(routeKey);
    pipeline.expire(routeKey, STATS_TTL);
    if (job.attemptsMade > 0) {
      const retriedKey = `sf:stats:${date}:retried`;
      pipeline.incr(retriedKey);
      pipeline.expire(retriedKey, STATS_TTL);
    }
    await pipeline.exec();

    return;
  }

  // 5. Handle second 401 after token refresh — retryable auth failure
  if (result.status === 401) {
    logger.error({
      event: 'sf_forward_failed',
      route,
      sfPath,
      sfStatus: 401,
      attempt: job.attemptsMade + 1,
      durationMs: result.durationMs,
      jobId: job.id,
      enqueuedAt,
      error: 'Salesforce returned 401 after token refresh',
      payload: body,
    });

    throw new Error('Salesforce returned 401 after token refresh');
  }

  // 6. Handle 4xx (not 401) — bad data, no retry
  if (result.status >= 400 && result.status < 500) {
    // SF errors can be an array [{message, errorCode}] or an object {message, errorCode}
    let sfErrorDetail: string;
    if (Array.isArray(result.body) && result.body.length > 0) {
      const first = result.body[0] as Record<string, unknown>;
      sfErrorDetail = String(first.message || first.errorCode || JSON.stringify(result.body));
    } else if (result.body && typeof result.body === 'object') {
      const obj = result.body as Record<string, unknown>;
      sfErrorDetail = String(obj.message || obj.errorCode || JSON.stringify(result.body));
    } else {
      sfErrorDetail = JSON.stringify(result.body);
    }

    logger.error({
      event: 'sf_forward_failed',
      route,
      sfPath,
      sfStatus: result.status,
      sfBody: result.body,
      attempt: job.attemptsMade + 1,
      durationMs: result.durationMs,
      jobId: job.id,
      enqueuedAt,
      error: `Salesforce returned ${result.status}`,
      payload: body,
    });

    // Post 4xx alert to Slack immediately
    await postError({
      header: '⚠️ Salesforce rejected the payload (4xx)',
      body:
        `*Route:*     ${route}\n` +
        `*SF Path:*   ${process.env.SF_BASE_URL}${sfPath}\n` +
        `*SF Status:* ${result.status}\n` +
        `*SF Error:*  ${sfErrorDetail}\n` +
        `*Job ID:*    ${job.id}\n\n` +
        `Payload:\n\`\`\`${JSON.stringify(body, null, 2)}\`\`\``,
    });

    // Increment failed stat with TTL
    const date = getAESTDate();
    const failedKey = `sf:stats:${date}:failed`;
    await redis.incr(failedKey);
    await redis.expire(failedKey, STATS_TTL);

    // Detail goes into job.failedReason, which POST /crm/jobs/status reports back
    // to the sync. Keep the "Salesforce returned <status>" prefix (worker.ts parses it).
    throw new UnrecoverableError(
      `Salesforce returned ${result.status}: ${sfErrorDetail}`.slice(0, 500),
    );
  }

  // 7. Handle 5xx / other — retryable error
  const sfBodyStr = typeof result.body === 'string'
    ? result.body
    : JSON.stringify(result.body);

  logger.error({
    event: 'sf_forward_failed',
    route,
    sfPath,
    sfStatus: result.status,
    sfBody: result.body,
    attempt: job.attemptsMade + 1,
    durationMs: result.durationMs,
    jobId: job.id,
    enqueuedAt,
    error: `Salesforce returned ${result.status}`,
    payload: body,
  });

  throw new Error(`Salesforce returned ${result.status}: ${sfBodyStr}`);
}
