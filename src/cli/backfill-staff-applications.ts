import { STAFF_APPLICATIONS } from '../discussions/application-matching.js';
import { runBackfillCommand } from './backfill-runner.js';

runBackfillCommand({
  script: 'backfill:staff-applications',
  subject: STAFF_APPLICATIONS,
});
