import { browsers, completeMatrix, viewports } from './contract.mjs';

export default class C07MatrixReporter {
  printsToStdio() { return true; }

  onBegin(_config, suite) {
    this.suite = suite;
  }

  onEnd(result) {
    const tests = this.suite?.allTests() ?? [];
    for (const engine of browsers) {
      for (const size of Object.keys(viewports)) {
        const lane = engine + '-' + size;
        const cases = tests.filter(test => test.parent.project()?.name === lane);
        const passed = cases.filter(test => test.outcome() === 'expected' && test.results[0]?.status === 'passed');
        console.log(`C07 ${lane}: ${passed.length}/${cases.length} passed`);
      }
    }
    if (result.status !== 'passed') {
      console.error('C07 browser matrix did not pass. Runner status:', result.status);
      return;
    }
    if (!completeMatrix(tests)) {
      console.error('C07 browser matrix incomplete. All 24 required executions must pass once.');
      return { status: 'failed' };
    }
    console.log('C07 Playwright matrix passed: 24/24. Tor Browser and process-restart qualification are separate.');
  }
}
