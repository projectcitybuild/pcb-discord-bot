import { BUILDER_RANK_APPLICATIONS } from '../discussions/application-matching.js';
import { runBackfillCommand } from './backfill-runner.js';

runBackfillCommand({
  script: 'backfill:review-discussions',
  subject: BUILDER_RANK_APPLICATIONS,
});
