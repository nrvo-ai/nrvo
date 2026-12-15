// Every test starts with jobs that start no Workflow and the real fetch service client: a test
// that runs a job's Workflow says so (setJobStartForTests(null), with a fake service).

import { beforeEach } from 'vitest';
import { setFetchServiceForTests } from '../fetchService.ts';
import { setJobStartForTests } from '../objects/space.ts';

beforeEach(() => {
  setJobStartForTests(async () => {});
  setFetchServiceForTests(null);
});
