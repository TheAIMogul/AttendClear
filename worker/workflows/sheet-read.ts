// Durable Cloudflare Workflow for sheet reading: survives timeouts, retries transient vision/matching errors automatically.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { matchRosterStep, saveReadStep, scorePreviewStep, validatePhotoStep, visionReadStep } from '../lib/sheets';
import type { Env } from '../lib/util';

export interface SheetReadParams {
  orgId: number;
  sessionId: number;
  origin: string;
  includePrivate?: boolean;
}

export class SheetReadWorkflow extends WorkflowEntrypoint<Env, SheetReadParams> {
  async run(event: WorkflowEvent<SheetReadParams>, step: WorkflowStep) {
    const { orgId, sessionId, origin, includePrivate = false } = event.payload;
    try {
      const validated = await step.do('validate-photo', async () => {
        await this.env.DB.prepare(
          `UPDATE sessions SET workflow_status = 'running', workflow_error = NULL WHERE id = ? AND org_id = ?`,
        ).bind(sessionId, orgId).run();
        return validatePhotoStep(this.env, orgId, sessionId, includePrivate);
      });

      if (validated.cached_read) {
        await step.do('mark-cached-complete', async () => {
          await this.env.DB.prepare(
            `UPDATE sessions SET workflow_status = 'complete', workflow_error = NULL WHERE id = ? AND org_id = ?`,
          ).bind(sessionId, orgId).run();
        });
        return { session_id: sessionId, status: 'read' as const, cached: true };
      }

      const vision = await step.do(
        'vision-read',
        { retries: { limit: 3, delay: '2 seconds', backoff: 'exponential' }, timeout: '60 seconds' },
        async () => visionReadStep(this.env, orgId, origin, sessionId),
      );

      const matched = await step.do(
        'match-roster',
        { retries: { limit: 2, delay: '2 seconds', backoff: 'exponential' }, timeout: '45 seconds' },
        async () => matchRosterStep(this.env, orgId, sessionId, vision, includePrivate),
      );

      const readResp = await step.do('score-preview', async () => scorePreviewStep(this.env, orgId, matched));

      await step.do('save-read', async () => {
        await saveReadStep(this.env, orgId, sessionId, readResp, {
          programId: matched.program_id,
          siteId: matched.site_id,
        });
      });

      return { session_id: sessionId, status: 'read' as const, rows: readResp.rows.length };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not read this sheet. Try again.';
      await this.env.DB.prepare(
        `UPDATE sessions SET workflow_status = 'errored', workflow_error = ? WHERE id = ? AND org_id = ?`,
      ).bind(message.slice(0, 400), sessionId, orgId).run();
      throw err;
    }
  }
}
