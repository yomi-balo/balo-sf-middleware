import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sfForwardQueue } from '../queue/client.js';

// Batch job-status lookup for the Python sync engine.
//
// Every CRM route answers 202 as soon as the job is QUEUED, before Salesforce has
// seen it, so a 202 alone does not mean the record was saved. The sync calls this
// endpoint on its next run to learn each job's real outcome. A job Salesforce
// rejected is then dropped from the sync's diff baseline and re-sent in full,
// instead of the record being stranded behind partial (diff-only) updates.
//
// Completed jobs are pruned after 7 days (removeOnComplete), failed jobs are kept
// (removeOnFail: false), so "unknown" for an old job id means it completed.

const MAX_IDS = 500;

interface JobStatus {
  state: string;            // completed | failed | active | waiting | delayed | ... | unknown
  failedReason?: string;
  attemptsMade?: number;
  enqueuedAt?: string;
  finishedOn?: string;
}

export default async function jobsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post(
    '/crm/jobs/status',
    async (request: FastifyRequest<{ Body: { ids?: unknown } }>, reply) => {
      const ids = request.body?.ids;
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' && typeof id !== 'number')) {
        return reply.code(400).send({ error: 'Body must be {"ids": [jobId, ...]}' });
      }
      if (ids.length > MAX_IDS) {
        return reply.code(400).send({ error: `At most ${MAX_IDS} ids per request` });
      }

      const jobs: Record<string, JobStatus> = {};
      await Promise.all(
        ids.map(async (raw) => {
          const id = String(raw);
          const job = await sfForwardQueue.getJob(id);
          if (!job) {
            jobs[id] = { state: 'unknown' };
            return;
          }
          const state = await job.getState();
          jobs[id] = {
            state,
            failedReason: job.failedReason || undefined,
            attemptsMade: job.attemptsMade,
            enqueuedAt: job.data?.enqueuedAt,
            finishedOn: job.finishedOn ? new Date(job.finishedOn).toISOString() : undefined,
          };
        }),
      );

      return reply.send({ jobs });
    },
  );
}
