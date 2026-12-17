// Unit checks for scripts/flake-detector.js: verdicts, "not run" handling,
// the Wilson bound and quantiles. No browser or database needed.
const assert = require('assert');
const { summarise, wilsonUpper, quantile } = require('../scripts/flake-detector');

const step = (name, status, ms = 10, message) => ({ name, status, ms, ...(message ? { message } : {}) });
const run = (i, steps, ok = steps.every((s) => s.status === 'passed')) => ({
  run: i, ok, exit_code: ok ? 0 : 1, signal: null, duration_ms: 100, steps, unattributed_failure: false
});

// A passes always; B passes in runs 1-2 and fails in run 3; C never runs in
// run 3 (after B failed), so it is stable on the 2 runs where it ran.
const tests = summarise([
  run(1, [step('A', 'passed', 10), step('B', 'passed', 20), step('C', 'passed', 30)]),
  run(2, [step('A', 'passed', 12), step('B', 'passed', 22), step('C', 'passed', 32)]),
  run(3, [step('A', 'passed', 14), step('B', 'failed', 5, 'timeout')])
]);
const by = Object.fromEntries(tests.map((t) => [t.name, t]));
assert.deepStrictEqual(tests.map((t) => t.name), ['A', 'B', 'C'], 'step order as first seen; no whole-run row');
assert.strictEqual(by.A.verdict, 'stable');
assert.strictEqual(by.B.verdict, 'flaky');
assert.strictEqual(by.B.pass_rate, 0.6667);
assert.strictEqual(by.C.verdict, 'stable', 'a step that never ran after a failure is not a failure');
assert.strictEqual(by.C.not_run, 1);
assert.strictEqual(by.C.passed + by.C.failed, 2);
assert.deepStrictEqual(by.B.failures, [{ run: 3, ms: 5, message: 'timeout' }]);
assert.strictEqual(by.A.duration_ms.p50, 12);
assert.strictEqual(by.B.duration_ms.n, 2, 'timings only from passing runs');

// Always failing.
const failing = summarise([run(1, [step('X', 'failed')]), run(2, [step('X', 'failed')])]);
assert.strictEqual(failing[0].verdict, 'failing');

// A crash with no step reported is blamed on the whole run, not on a step.
const crash = summarise([
  run(1, [step('A', 'passed')]),
  { ...run(2, [step('A', 'passed')], false), exit_code: null, signal: 'timeout', unattributed_failure: true }
]);
const whole = crash.find((t) => t.name === '(whole run)');
assert.ok(whole, 'whole-run row added for an unattributed failure');
assert.strictEqual(whole.failed, 1);
assert.strictEqual(whole.not_run, 1);

// A command with no step lines is one test judged by its exit code.
const plain = summarise([run(1, [], true), run(2, [], false)]);
assert.deepStrictEqual(plain.map((t) => [t.name, t.verdict]), [['(whole run)', 'flaky']]);

// Wilson 95% upper bound: 0 of 20 failures is "under about 16%", not zero.
assert.strictEqual(wilsonUpper(0, 20), 0.1611);
assert.strictEqual(wilsonUpper(0, 0), null);
assert.ok(wilsonUpper(10, 20) > 0.5 && wilsonUpper(10, 20) < 0.75);

assert.strictEqual(quantile([1, 2, 3, 4], 0.5), 2.5);
assert.strictEqual(quantile([], 0.5), null);

console.log('flake detector checks passed');
