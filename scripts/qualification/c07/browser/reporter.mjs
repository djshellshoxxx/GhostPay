import { completeMatrix } from './contract.mjs';

export default class C07MatrixReporter {
  onBegin(_config, suite) {
    this.suite = suite;
  }

  onEnd(result) {
    if (result.status !== 'passed') return;
    if (!this.suite || !completeMatrix(this.suite.allTests())) {
      console.error('C07 browser matrix incomplete. All 24 required executions must pass once.');
      return { status: 'failed' };
    }
    console.log('C07 Playwright matrix passed: 24/24. Tor Browser and process-restart qualification are separate.');
  }
}
