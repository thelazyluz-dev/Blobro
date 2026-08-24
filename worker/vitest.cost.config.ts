// A SEPARATE config for the D1 cost report (test/d1-cost.report.ts), which is
// deliberately outside the integration suite's `test/**/*.integration.test.ts`
// glob: it measures rather than asserts, seeds thousands of rows and sleeps
// through the production rate limits, so it must not run on the deploy gate.
//
// Run it by hand when a hot path changes:
//   cd worker && npx vitest run --config vitest.cost.config.ts
import base from './vitest.config';

export default {
  ...base,
  test: { ...base.test, include: ['test/d1-cost.report.ts'] },
};
