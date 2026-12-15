// Every test starts with the real analysis client (which reaches nothing in tests): a test that
// writes entity ids stubs the service (setAnalysisServiceForTests, e.g. with fixtureAnalysis()).

import { beforeEach } from 'vitest';
import { setAnalysisServiceForTests } from '../analysis/client.ts';

beforeEach(() => {
  setAnalysisServiceForTests(null);
});
