// SPDX-License-Identifier: MIT
export function formatInFlight(file, elapsedMs, testName) {
  return `[in-flight] ${file} ${Math.floor(elapsedMs / 1000)}s${testName ? ` ${testName}` : ''}`;
}

export class InFlightReporter {
  constructor(write = line => console.log(line)) {
    this.write = write;
    this.modules = new Map();
  }

  onTestRunStart() {
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const module of this.modules.values()) {
        const elapsed = now - module.startedAt;
        if (elapsed >= 120_000) {
          const testName = [...module.tests.values()].at(-1);
          this.write(formatInFlight(module.file, elapsed, testName));
        }
      }
    }, 60_000);
    this.timer.unref();
  }

  onTestModuleQueued(module) {
    this.modules.set(module.id, { file: module.relativeModuleId, startedAt: Date.now(), tests: new Map() });
  }

  onTestModuleStart(module) {
    if (!this.modules.has(module.id)) this.onTestModuleQueued(module);
  }

  onTestCaseReady(test) {
    this.modules.get(test.module.id)?.tests.set(test.id, test.fullName);
  }

  onTestCaseResult(test) {
    this.modules.get(test.module.id)?.tests.delete(test.id);
  }

  onTestModuleEnd(module) {
    this.modules.delete(module.id);
  }

  onTestRunEnd() {
    clearInterval(this.timer);
    this.modules.clear();
  }
}
