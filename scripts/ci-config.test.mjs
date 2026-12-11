import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parse, parseAllDocuments } from 'yaml';

const root = new URL('../', import.meta.url);
const read = file => readFileSync(new URL(file, root), 'utf8');
// pnpm 11+ writes the pinned pnpm in a first document and the project's dependencies in the last.
const lock = parseAllDocuments(read('pnpm-lock.yaml')).at(-1).toJS();
const require = createRequire(import.meta.url);

// Evaluates a workflow `if:` the way Actions would for these tests: `always()` is true, as for a gate after a failed
// dependency, and `a.*.b` maps over a list.
const actionsIf = (expression, github) =>
  new Function(
    'github',
    'always',
    'contains',
    'fromJSON',
    'startsWith',
    `return (${expression.replace(/\.\*\.(\w+)/g, '.map(item => item.$1)')});`
  )(
    { event: {}, ...github },
    () => true,
    (list, item) => list.includes(item),
    JSON.parse,
    (value, prefix) => (value ?? '').startsWith(prefix)
  );

test('desktop cache restores rediscover CMake tools while preserving compiled artifacts', t => {
  const steps = parse(read('.github/workflows/desktop.yml')).jobs.build.steps;
  const resetIndex = steps.findIndex(step => step.name === 'Reset restored CMake configuration');
  assert(resetIndex > steps.findIndex(step => step.uses === 'Swatinem/rust-cache@v2'));
  assert(resetIndex > steps.findIndex(step => step.name === 'Cache macOS CEF helper'));
  assert(resetIndex < steps.findIndex(step => step.name === 'Build'));
  const reset = steps[resetIndex];
  assert.equal(reset.if, undefined, 'every platform must reset restored CMake configuration');

  const cwd = mkdtempSync(join(tmpdir(), 'desktop-cmake-cache-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = () => {
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', reset.run], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  run(); // A first build has no target directory.
  const target = join(cwd, 'apps/camnc-desktop/src-tauri/target');
  const caches = [
    'release/build/cef-dll-sys-123/out/build/CMakeCache.txt',
    'tauri-cef-helper/target/release/build/cef-dll-sys-456/out/build/CMakeCache.txt',
  ];
  const retained = [
    'release/deps/libcef.rlib',
    'release/build/cef-dll-sys-123/out/build/CMakeFiles/wrapper.dir/wrapper.cc.o',
    'tauri-cef-helper/target/release/tauri-cef-helper',
  ];
  for (const file of [...caches, ...retained]) {
    const dest = join(target, file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, 'cached');
  }
  run();
  for (const file of caches) assert(!existsSync(join(target, file)), `${file} must be regenerated`);
  for (const file of retained) assert.equal(readFileSync(join(target, file), 'utf8'), 'cached');
});

for (const [workflow, job] of [
  ['ci.yml', 'browser'],
  ['ci.yml', 'specs'],
  ['setup-smoke.yml', 'setup-smoke'],
]) {
  test(`${workflow} ${job}: preinstalled browsers match the locked and installed Playwright versions`, () => {
    const { container } = parse(read(`.github/workflows/${workflow}`)).jobs[job];
    const version = lock.importers['.'].devDependencies.playwright.version;
    assert.equal(container.image, `mcr.microsoft.com/playwright:v${version}-noble`);
    assert.equal(require('playwright/package.json').version, version);
    // Vitest resolves Playwright from camNC, while smoke imports it from the repo root.
    const appRequire = createRequire(new URL('apps/camNC/package.json', root));
    assert.equal(appRequire('playwright/package.json').version, version);
  });
}

test('ci.yml test runs natively on ubuntu-24.04 without pulling the Playwright container', () => {
  const { test: headless } = parse(read('.github/workflows/ci.yml')).jobs;
  assert.equal(headless['runs-on'], 'ubuntu-24.04');
  assert.equal(headless.container, undefined, 'headless suites must not pay the Playwright container pull/gzip penalty');
  const detect = headless.steps.find(step => step.name === 'Detect browser tests changed by the PR');
  const pwNeeded = headless.steps.find(step => step.name === 'Check whether Playwright Chromium is needed');
  const ensure = headless.steps.find(step => step.name === 'Ensure Playwright Chromium is installed');
  const runTests = headless.steps.find(step => step.name === 'Run tests');
  const changed = headless.steps.find(step => step.name === 'Browser tests the PR changed');
  assert(detect && pwNeeded && ensure && runTests && changed);
  assert(
    headless.steps.indexOf(ensure) < headless.steps.indexOf(runTests),
    'Chromium must be ready before Playwright-backed package tests run'
  );
  assert.match(detect.run, /vitest\.node-files\.json/, 'skip Chromium when a PR only edits Node-allocated tests');
  assert.match(pwNeeded.run, /playwright/);
  assert.equal(ensure.if, "steps.pw-needed.outputs.needed == 'true'");
  assert.equal(changed.if, "steps.changed-browser.outputs.has-files == 'true'");
});

test('every file the fast test set skips still exists and CI still runs the full test task', () => {
  const skipped = JSON.parse(read('apps/camNC/vitest.fast-excludes.json'));
  assert(skipped.length >= 20);
  assert.equal(new Set(skipped).size, skipped.length);
  for (const file of skipped) assert(existsSync(new URL(`apps/camNC/${file}`, root)), `${file} is gone; update the list`);
  assert.doesNotMatch(read('.github/workflows/ci.yml'), /test:fast/);
});

test('browser test steps are bounded and the turbo cache action saves the directory turbo writes', () => {
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  const step = (job, name) => jobs[job].steps.find(s => s.name === name);
  for (const job of ['test', 'browser']) {
    const tests = step(job, 'Run tests');
    assert(tests['timeout-minutes'] > 0, `${job} Run tests must be bounded`);
    assert.match(tests.run, /--log-order=stream/, `${job} Run tests must stream logs`);
    assert.equal(step(job, 'Cache Turborepo').with.path, tests.env.TURBO_CACHE_DIR, `${job} cache dir mismatch`);
  }
  assert(step('specs', 'Run sketch behaviour specs')['timeout-minutes'] > 0);
});

test('the required Run tests check waits for every validation job and cannot hide failures', () => {
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  const required = Object.values(jobs).filter(job => job.name === 'Run tests');
  assert.equal(required.length, 1, 'branch protection must have one unambiguous required check');
  const [gate] = required;
  assert.deepEqual(
    [...gate.needs].sort(),
    Object.keys(jobs)
      .filter(id => jobs[id] !== gate)
      .sort()
  );
  assert.equal(gate.if, "always() && github.event_name != 'push'");
  // An aggregate check must execute a real failure check, even when one of its dependencies fails or skips.
  for (const job of gate.needs) {
    assert(Object.values(gate.steps[0].env).includes('${{ needs.' + job + '.result }}'));
  }
});

test('the required check rejects a failed, cancelled or skipped dependency', () => {
  const gate = parse(read('.github/workflows/ci.yml')).jobs.results.steps[0];
  const results = Object.keys(gate.env).filter(key => key.endsWith('_RESULT'));
  const allPassed = { ...Object.fromEntries(results.map(key => [key, 'success'])), QUEUE_ONLY_OPTIONAL: 'false' };
  const run = statuses => spawnSync('bash', ['-e', '-c', gate.run], { env: { PATH: process.env.PATH, ...statuses } });
  assert.equal(run(allPassed).status, 0);
  for (const key of results) {
    for (const status of ['failure', 'cancelled', 'skipped']) {
      assert.notEqual(run({ ...allPassed, [key]: status }).status, 0, `${key}=${status} must fail the required check`);
    }
  }
  // Only a PR without `full-ci` may skip the browser shards and specs, and even there they must not fail.
  const light = { ...allPassed, QUEUE_ONLY_OPTIONAL: 'true' };
  assert.equal(run({ ...light, BROWSER_RESULT: 'skipped', SPECS_RESULT: 'skipped' }).status, 0);
  assert.notEqual(run({ ...light, SPECS_RESULT: 'failure' }).status, 0);
  assert.notEqual(run({ ...light, BROWSER_RESULT: 'cancelled' }).status, 0);
  assert.notEqual(run({ ...light, SIM_RESULT: 'skipped' }).status, 0);
});

test('CI covers every runtime task and every browser shard, without duplicating other tests', () => {
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  const suites = [...jobs.test.strategy.matrix.include, ...jobs.browser.strategy.matrix.include];
  const selected = (tasks, filters) => {
    const plan = execFileSync(process.execPath, [require.resolve('turbo/bin/turbo'), 'run', ...tasks, ...filters, '--dry=json'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    // A task is either a name for every filtered package or a package#task id that runs regardless of the filter.
    return JSON.parse(plan)
      .tasks.filter(task => (tasks.includes(task.task) || tasks.includes(task.taskId)) && task.command !== '<NONEXISTENT>')
      .map(task => task.taskId);
  };
  // Headless resolves non-camNC `test` tasks into explicit pkg#test ids and runs them alongside camNC's headless tasks
  // in one Turbo invocation at --concurrency=1 so each Vitest pool gets all 4 vCPUs without pulling in `@wbcnc/camNC#test`.
  const headlessRun = jobs.test.steps.find(step => step.name === 'Run tests').run;
  assert.match(headlessRun, /run \$\{\{ matrix\.tasks \}\} \$\{\{ matrix\.filter \}\} --dry=json/);
  assert.match(headlessRun, /@wbcnc\/camNC#\$\{app_task\}/);
  assert.match(headlessRun, /run "\$\{tasks\[@\]\}" --log-order=stream --concurrency=1/);
  assert.doesNotMatch(headlessRun, /--parallel(?:\s|$)/);
  const headless = suites.filter(suite => suite.tasks !== 'test:browser');
  assert.deepEqual(
    headless.map(suite => suite.suite),
    ['headless']
  );
  const headlessPkgTasks = selected(headless[0].tasks.split(/\s+/), headless[0].filter.split(/\s+/));
  const headlessAppTasks = headless[0]['app-tasks'].split(/\s+/).map(task => `@wbcnc/camNC#${task}`);
  const combinedHeadless = selected([...headlessPkgTasks, ...headlessAppTasks], []);
  const assigned = [
    ...combinedHeadless,
    ...suites
      .filter(suite => suite.tasks === 'test:browser')
      .flatMap(suite => selected(suite.tasks.split(/\s+/), suite.filter.split(/\s+/))),
  ];
  const expected = [
    ...selected(['test'], ['--filter=!@wbcnc/camNC']),
    ...selected(['test:domain', 'test:worker', 'test:licenses', 'test:browser'], ['--filter=@wbcnc/camNC']),
    // One browser shard runs test:browser in the plan above; each further shard runs it again.
    ...Array(suites.filter(suite => suite.tasks === 'test:browser').length - 1).fill('@wbcnc/camNC#test:browser'),
  ];
  assert.deepEqual(assigned.sort(), expected.sort());
  assert(!combinedHeadless.includes('@wbcnc/camNC#test'), 'combined headless run must never schedule @wbcnc/camNC#test');
  assert.deepEqual(
    suites
      .filter(suite => suite.tasks === 'test:browser')
      .map(suite => suite.args)
      .sort(),
    ['--shard=1/3', '--shard=2/3', '--shard=3/3']
  );
  // Both gates run serially in one job, after its functional tests, and never through turbo's cache.
  assert.deepEqual(suites.map(suite => suite.performance).filter(Boolean), ['pnpm run test:performance']);
  const scripts = JSON.parse(read('package.json')).scripts;
  assert.match(scripts['test:performance'], /^pnpm --filter @wbcnc\/cam test:performance && pnpm --filter @wbcnc\/camNC test:performance$/);
  const steps = parse(read('.github/workflows/ci.yml')).jobs.test.steps.map(step => step.name);
  assert(steps.indexOf('Performance gates') > steps.indexOf('Run tests'));
  // Local cold runs must not multiply several independent CAD/WASM worker pools on a shared developer host.
  for (const name of ['test', 'test:fast']) {
    const command = scripts[name].split(' && ')[0];
    const turboOptions = command.slice(0, command.indexOf(' -- '));
    assert.match(turboOptions, /--concurrency=1(?:\s|$)/, `${name} must serialize its headless packages locally`);
    assert.doesNotMatch(turboOptions, /--parallel(?:\s|$)/, '--parallel would ignore the worker budget');
  }
  const specs = parse(read('.github/workflows/ci.yml')).jobs.specs;
  assert.deepEqual(specs.strategy.matrix.shard, ['1/3', '2/3', '3/3']);
  assert.match(specs.steps.find(step => step.name === 'Run sketch behaviour specs').run, /--shard=\$\{\{ matrix.shard \}\}/);
  // The scenario sharding reserves room on the first shard only, so its extra checks must stay there.
  const extraShards = specs.steps.flatMap(step =>
    [...String(step.if ?? '').matchAll(/matrix\.shard == '([^']+)'/g)].map(match => match[1])
  );
  assert(extraShards.length > 0);
  assert.deepEqual([...new Set(extraShards)], ['1/3']);
});

test('the Mergify queue runs all validation, PRs run the quick suites and main only warms caches', () => {
  const workflow = parse(read('.github/workflows/ci.yml'));
  assert.equal(workflow.on.merge_group, undefined, 'Mergify batches are pull requests; GitHub merge groups are gone');
  assert(workflow.on.pull_request, 'ordinary PR checks must still run');
  assert(workflow.on.push, 'main checks must still run');
  assert.equal(workflow.concurrency.group, 'ci-${{ github.event.pull_request.number || github.run_id }}');
  assert.equal(workflow.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  const pr = (labels, head_ref = 'feature/example') => ({
    event_name: 'pull_request',
    head_ref,
    event: { pull_request: { labels: labels.map(name => ({ name })) } },
  });
  const runs = (job, github) => job.if === undefined || actionsIf(job.if, github);
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const github of [pr([], 'mergify/merge-queue/main/batch-example'), pr(['full-ci'])]) {
      assert(runs(job, github), `${id} must not skip validation on ${github.event_name} events`);
    }
  }
  // A PR runs the quick suites; a Mergify batch validates the whole batch with everything once.
  const onPr = Object.keys(workflow.jobs).filter(id => runs(workflow.jobs[id], pr(['enhancement'])));
  assert.deepEqual(onPr.sort(), ['checks', 'fluidnc-sim', 'results', 'test']);
  // A PR runs only the headless matrix entry; the browser shards are their own job, so no include adds them back.
  assert.deepEqual(
    workflow.jobs.test.strategy.matrix.include.map(entry => entry.suite),
    ['headless']
  );
  assert(onPr.every(id => workflow.jobs[id].strategy?.matrix?.exclude === undefined));
  assert.equal(workflow.jobs.test.container, undefined, 'headless suites run natively on ubuntu-24.04');
  assert(workflow.jobs.browser.container?.image, 'browser shards run in the Playwright container');
  // The queue validated the commit that lands on main, so main only warms caches through the checks job.
  const onMain = Object.keys(workflow.jobs).filter(id => runs(workflow.jobs[id], { event_name: 'push' }));
  assert.deepEqual(onMain, ['checks']);
  for (const [job, step] of [
    ['test', 'Run tests'],
    ['browser', 'Run tests'],
    ['specs', 'Run sketch behaviour specs'],
  ]) {
    assert.match(
      workflow.jobs[job].steps.find(entry => entry.name === step).env.TURBO_FORCE,
      /schedule/,
      `${step} must not replay cached results on scheduled runs`
    );
  }
  // Scheduled and manual runs on main run every suite, so Mergify's flaky-test detection sees the tests on main.
  assert(workflow.on.schedule?.length, 'main must run the full suites on a schedule');
  for (const event_name of ['schedule', 'workflow_dispatch']) {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      assert(runs(job, { event_name, head_ref: '', event: {} }), `${id} must run on ${event_name}`);
    }
  }
});

test('Mergify batches retain the required gate, branch protections and explicit merge consent', () => {
  const config = parse(read('.mergify.yml'));
  // CI success alone never queues a PR: the only automatic queueing is for PRs someone labelled `ready`.
  // pull_request_rules never run here (Mergify's Workflow Automation is off), so the label lives in auto-merge conditions.
  assert.equal(config.pull_request_rules, undefined);
  assert.deepEqual(config.merge_protections_settings?.auto_merge_conditions, ['base = main', 'label = ready']);
  assert.equal(config.merge_queue.mode, 'serial', 'speculative batches must include preceding changes');
  // One batch's 10 jobs plus PR CI fit the 20 concurrent runners; two batches did not.
  assert.equal(config.merge_queue.max_parallel_checks, 1);
  // Only a flaky-test fix discards running batches; other CI fixes wait for the running batch.
  const interrupting = config.priority_rules.filter(rule => rule.allow_checks_interruption);
  assert.deepEqual(
    interrupting.map(rule => rule.conditions),
    [['label = flaky-test']]
  );
  assert.equal(config.merge_queue.skip_intermediate_results ?? false, false);
  assert.equal(config.queue_rules.length, 1);
  const [queue] = config.queue_rules;
  assert(queue.queue_conditions.includes('base = main'));
  assert(queue.queue_conditions.includes('-draft'));
  // GitHub's protections gate the merge; a fix may queue before its own CI ends, because the batch runs every check.
  assert.equal(queue.branch_protection_injection_mode, 'merge');
  assert.equal(queue.merge_method, 'squash');
  assert(queue.batch_size > 1 && queue.batch_size <= 3);
  assert.equal(queue.max_checks_retries, 0);
  const required = Object.values(parse(read('.github/workflows/ci.yml')).jobs).find(job => job.name === 'Run tests');
  assert(required);
  const gate = `check-success = ${required.name}`;
  assert(queue.merge_conditions.includes(gate), 'batches must pass the validation gate');
  // Only a labelled test or CI fix may queue before its own CI passes.
  assert.deepEqual(
    queue.queue_conditions.filter(condition => typeof condition === 'object'),
    [{ or: [gate, 'label = ci-fix', 'label = flaky-test'] }]
  );
  assert.deepEqual(queue.queue_conditions.filter(condition => typeof condition === 'string').sort(), ['-draft', 'base = main']);
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  const browserChecks = jobs.browser.strategy.matrix.include.map(({ suite }) => `Tests (${suite})`);
  const specChecks = jobs.specs.strategy.matrix.shard.map(shard => `Behaviour specs (${shard})`);
  assert.deepEqual(
    queue.merge_conditions.filter(condition => !queue.queue_conditions.includes(condition)).sort(),
    [required.name, ...browserChecks, ...specChecks].map(name => `check-success = ${name}`).sort(),
    'distinct merge conditions must require all browser/spec checks, preventing direct merge after only light PR CI'
  );
});

test('only merge-queue browser shards retry a failed test, and the flaky-test reporter reads what they retried', () => {
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  const expression = jobs.browser.steps.find(step => step.name === 'Run tests').env.VITEST_RETRY.slice(3, -3);
  const retry = (head_ref, event_name = 'pull_request') =>
    new Function('github', 'startsWith', `return (${expression});`)({ event_name, head_ref }, (value, prefix) =>
      (value ?? '').startsWith(prefix)
    );
  assert.equal(retry('mergify/merge-queue/main/batch-1'), '1');
  assert.equal(retry('feature/example'), '0', 'PR and full-ci runs must fail on a flaky try');
  assert.equal(retry('', 'schedule'), '0', 'scheduled runs feed flaky detection and retry nothing');
  assert.equal(jobs.test.steps.find(step => step.name === 'Run tests').env.VITEST_RETRY, undefined, 'headless tests must never retry');
  assert.match(read('apps/camNC/vitest.config.ts'), /retry: Number\(process\.env\.VITEST_RETRY\) \|\| 0/);
  assert.match(read('scripts/test-timings.mjs'), /RETRIED/);
  const quarantine = jobs.browser.steps.find(step => step.name === 'Quarantine flaky tests');
  const tests = jobs.browser.steps.findIndex(step => step.name === 'Run tests');
  assert(jobs.browser.steps.indexOf(quarantine) < tests, 'the quarantine list must be in $GITHUB_ENV before the tests run');
  assert.equal(quarantine.if, "github.event_name == 'pull_request' && startsWith(github.head_ref, 'mergify/merge-queue/')");
  assert.equal(quarantine['continue-on-error'], true);
  assert.equal(jobs.browser.permissions.issues, 'read');
  assert.equal(jobs.test.permissions.issues, undefined, 'headless job does not read quarantine issues');
  // Quarantined tests still run, without gating, and report their failures.
  const isolated = jobs.browser.steps.find(step => step.name === 'Quarantined tests (not gating)');
  assert(jobs.browser.steps.indexOf(isolated) > tests);
  assert.equal(isolated['continue-on-error'], true);
  assert.equal(isolated.env.VITEST_QUARANTINE_ONLY, '1');
  assert.match(isolated.if, /env\.VITEST_QUARANTINE != '\[\]'/);
  assert.match(read('scripts/test-timings.mjs'), /QUARANTINE FAILED/);
  const config = read('apps/camNC/vitest.config.ts');
  assert.match(config, /src\/test\/quarantine\.ts/);
  assert.match(config, /process\.env\.VITEST_QUARANTINE/);
});

test('Mergify draft batch PRs trigger all validation without needing merge_group events', () => {
  const workflow = parse(read('.github/workflows/ci.yml'));
  const trigger = workflow.on.pull_request;
  assert(trigger.branches.includes('main'));
  assert.equal(trigger.paths, undefined);
  assert.equal(trigger['paths-ignore'], undefined);
  for (const action of ['opened', 'synchronize', 'reopened']) {
    assert(trigger.types === undefined || trigger.types.includes(action));
  }
  const github = {
    event_name: 'pull_request',
    head_ref: 'mergify/merge-queue/main/batch-example',
    event: {
      pull_request: { labels: [], draft: true, user: { login: 'mergify[bot]' }, head: { ref: 'mergify/merge-queue/main/batch-example' } },
    },
  };
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const runs = job.if === undefined || actionsIf(job.if, github);
    assert(runs, `${id} must validate Mergify draft PRs`);
  }
  const optionalExpression = workflow.jobs.results.steps[0].env.QUEUE_ONLY_OPTIONAL.slice(3, -3);
  assert.equal(actionsIf(optionalExpression, github), false, 'batch gates must reject skipped browser/spec jobs');
  assert.equal(actionsIf(optionalExpression, { ...github, head_ref: 'feature/example' }), true, 'ordinary PRs retain the lighter CI path');
});

test('only the checks job on main saves the pnpm store, native jobs use zstd and container jobs keep gzip', () => {
  const workflow = parse(read('.github/workflows/ci.yml'));
  const action = parse(read('.github/actions/install-dependencies/action.yml'));
  assert.doesNotMatch(
    read('.github/workflows/ci.yml'),
    /actions\/setup-node|pnpm install|cache: ["']?pnpm/,
    'jobs install through the shared action'
  );
  assert.doesNotMatch(JSON.stringify(action), /"cache":/, 'setup-node must not save the store after every job');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id === 'results') continue;
    const install = job.steps.find(step => step.uses === './.github/actions/install-dependencies');
    assert(install, `${id} must install through the shared action`);
    assert.equal(install.with?.['save-cache'], id === 'checks' ? "${{ github.event_name == 'push' }}" : undefined, id);
  }
  const steps = action.runs.steps;
  const byName = name => steps.find(step => step.name === name);
  const index = name => steps.findIndex(step => step.name === name);
  const restore = byName('Restore pnpm store');
  const saveNative = byName('Save pnpm store');
  const saveContainer = byName('Save container pnpm store');
  assert(!steps.some(step => step.uses?.startsWith('actions/cache@')), 'a combined cache step would save in every job');
  assert.equal(restore.uses, 'actions/cache/restore@v6');
  assert.equal(saveNative.uses, 'actions/cache/save@v6');
  assert.equal(saveContainer.uses, 'actions/cache/save@v6');
  assert.equal(restore.with.path, saveNative.with.path);
  assert.equal(restore.with.path, saveContainer.with.path);
  assert.equal(saveNative.with.key, '${{ steps.restore.outputs.cache-primary-key }}');
  assert.match(restore.with.key, /hashFiles\('pnpm-lock\.yaml'\)/);
  assert.equal(saveNative.if, "inputs.save-cache == 'true' && steps.restore.outputs.cache-hit != 'true'");
  assert.match(saveContainer.if, /inputs\.save-cache == 'true'/);
  // A cached path outside the workspace resolves differently in the Playwright container.
  assert(!/^[/~]|\.\./.test(restore.with.path), 'cache a workspace-relative path');
  assert.match(
    byName('Keep the pnpm store in the workspace').run,
    new RegExp(`PNPM_CONFIG_STORE_DIR=\\$GITHUB_WORKSPACE/${restore.with.path}"`)
  );
  assert(read('.gitignore').split('\n').includes(restore.with.path));
  // Native jobs restore with zstd (never hiding zstd during restore); only save-cache briefly hides zstd to maintain
  // the container gzip entry, then restores zstd before saving the native entry and later cache steps.
  assert(index('Detect cache compression') < index('Restore pnpm store'));
  assert(index('Install packages') < index('Hide zstd to check container pnpm store'));
  assert.match(byName('Hide zstd to check container pnpm store').if, /inputs\.save-cache == 'true'/);
  assert(index('Hide zstd to check container pnpm store') < index('Check container pnpm store'));
  assert(index('Check container pnpm store') < index('Save container pnpm store'));
  assert(index('Save container pnpm store') < index('Restore zstd for native cache steps'));
  assert(index('Restore zstd for native cache steps') < index('Save pnpm store'));
  assert.equal(byName('Install packages').env?.SKIP_SIMPLE_GIT_HOOKS, '1');
  assert.match(byName('Install packages').run, /--prefer-offline/);
});

test('FluidNC simulator and performance gates scope PR diffs accurately without weakening full validation', () => {
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  const simScope = jobs['fluidnc-sim'].steps.find(step => step.id === 'scope');
  const simPattern = new RegExp(simScope.run.match(/grep -qE '([^']+)'/)[1]);
  for (const file of [
    'packages/fluidnc/src/protocol.ts',
    'packages/cam/src/pauseMarker.ts',
    'pnpm-lock.yaml',
    '.github/workflows/ci.yml',
  ]) {
    assert(simPattern.test(file), `fluidnc-sim must run for ${file}`);
  }
  for (const file of ['apps/camNC/src/cad/CadEditor.tsx', 'packages/cam/src/pocketOperation.ts', 'docs/TESTING.md']) {
    assert(!simPattern.test(file), `fluidnc-sim must skip ${file}`);
  }
  const simScopedExpr = simScope.env.SCOPED_PR.slice(3, -3);
  const pr = (labels, head_ref = 'feature/example') => ({
    event_name: 'pull_request',
    head_ref,
    event: { pull_request: { labels: labels.map(name => ({ name })) } },
  });
  assert.equal(actionsIf(simScopedExpr, pr([])), true, 'ordinary PRs use fluidnc-sim diff scope');
  assert.equal(
    actionsIf(simScopedExpr, pr([], 'mergify/merge-queue/main/batch-1')),
    true,
    'merge-queue batches use fluidnc-sim diff scope'
  );
  assert.equal(actionsIf(simScopedExpr, pr(['full-ci'])), false, 'full-ci PRs always run fluidnc-sim');
  assert.equal(
    actionsIf(simScopedExpr, { event_name: 'schedule', head_ref: '', event: {} }),
    false,
    'scheduled runs always run fluidnc-sim'
  );

  const perfScope = jobs.test.steps.find(step => step.id === 'perf-scope');
  const perfStep = jobs.test.steps.find(step => step.name === 'Performance gates');
  assert.equal(perfStep.if, "matrix.performance != '' && steps.perf-scope.outputs.run == 'true'");
  const perfPattern = new RegExp(perfScope.run.match(/grep -qE '([^']+)'/)[1]);
  for (const file of [
    'packages/cam/src/pocketOperation.ts',
    'packages/cam-settings/src/index.ts',
    'packages/cad/src/assemblyCollisions.ts',
    'packages/cad-script/src/inspect.ts',
    'apps/camNC/src/cam/boards.ts',
    'apps/camNC/src/workers/cam.worker.ts',
    'apps/camNC/vitest.domain-performance.config.ts',
    'pnpm-lock.yaml',
    '.github/workflows/ci.yml',
  ]) {
    assert(perfPattern.test(file), `performance gates must run for ${file}`);
  }
  for (const file of ['docs/TESTING.md', 'apps/camNC/src/cad/CadEditor.tsx', 'packages/fluidnc/src/protocol.ts']) {
    assert(!perfPattern.test(file), `performance gates must skip ${file} on ordinary PRs`);
  }
  const perfScopedExpr = perfScope.env.ORDINARY_PR.slice(3, -3);
  assert.equal(actionsIf(perfScopedExpr, pr([])), true, 'ordinary PRs gate performance tests by path');
  assert.equal(
    actionsIf(perfScopedExpr, pr([], 'mergify/merge-queue/main/batch-1')),
    false,
    'merge-queue batches always run performance gates'
  );
  assert.equal(actionsIf(perfScopedExpr, pr(['full-ci'])), false, 'full-ci PRs always run performance gates');
  assert.equal(
    actionsIf(perfScopedExpr, { event_name: 'schedule', head_ref: '', event: {} }),
    false,
    'scheduled runs always run performance gates'
  );
});

test('behaviour specs build once per shard with VITE_SPEC_HOOKS=1 and share vite preview on shard 1/3', () => {
  const { specs } = parse(read('.github/workflows/ci.yml')).jobs;
  const turbo = JSON.parse(read('turbo.json').replace(/^\s*\/\/.*$/gm, ''));
  assert(turbo.tasks.build.env.includes('VITE_SPEC_HOOKS'), 'turbo build must hash VITE_SPEC_HOOKS');
  assert(turbo.tasks['spec:cad'].passThroughEnv.includes('SPEC_BASE_URL'), 'turbo spec:cad must pass through SPEC_BASE_URL');
  assert(turbo.tasks['spec:cad'].passThroughEnv.includes('SPEC_USE_PREVIEW'), 'turbo spec:cad must pass through SPEC_USE_PREVIEW');
  const index = name => specs.steps.findIndex(step => step.name === name);
  const build = specs.steps[index('Build app with spec hooks')];
  const start = specs.steps[index('Start shared preview server')];
  const runSpecs = specs.steps[index('Run sketch behaviour specs')];
  const stop = specs.steps[index('Stop shared preview server')];
  assert(build && start && runSpecs && stop);
  assert.equal(build.env.VITE_SPEC_HOOKS, '1');
  assert.equal(runSpecs.env.SPEC_USE_PREVIEW, '1');
  assert(index('Build app with spec hooks') < index('Start shared preview server'));
  assert(index('Start shared preview server') < index('Run sketch behaviour specs'));
  assert(index('Check rendering a saved design') < index('Stop shared preview server'));
  assert.match(stop.if, /^always\(\)/);
});

test('remote caching uses short-lived tokens and skips untrusted fork PRs', () => {
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  for (const id of ['checks', 'test', 'browser', 'specs']) {
    // issues: read is for the test job's quarantine list, in a permissions block other jobs share.
    const { issues, ...permissions } = jobs[id].permissions;
    assert.deepEqual(permissions, { contents: 'read', 'id-token': 'write' });
    assert(issues === undefined || issues === 'read');
    const auth = jobs[id].steps.find(step => step.name === 'Authenticate remote cache');
    assert.equal(auth.uses, 'vercel/setup-turborepo-remote-cache-action@135046f5efcadb17337d9b29b8d5b4035ae64b10');
    assert.equal(auth.with.team, '${{ vars.TURBO_TEAM }}');
    assert.equal(auth.with.audience, 'https://vercel.com/camnc-ci-cache');
    assert.equal(auth.with.policy, '${{ vars.TURBO_POLICY_ID }}');
    const enabled = new Function('github', 'vars', `return (${auth.if});`);
    const event = (event_name, head = 'plainoss/camNC') => ({
      event_name,
      repository: 'plainoss/camNC',
      event: { pull_request: { head: { repo: { full_name: head } } } },
    });
    for (const name of ['push', 'pull_request']) {
      assert.equal(enabled(event(name), { TURBO_TEAM: 'cache-team' }), true);
      assert.equal(enabled(event(name), { TURBO_TEAM: '' }), false);
    }
    assert.equal(enabled(event('pull_request', 'contributor/camNC'), { TURBO_TEAM: 'cache-team' }), false);
    assert(
      jobs[id].steps.some(step => step.uses === 'actions/cache@v6'),
      'retain local snapshot warming until remote reuse is verified'
    );
  }
  for (const id of ['results', 'fluidnc-sim']) {
    assert.equal(jobs[id].permissions, undefined, 'non-Turbo jobs must not request identity tokens');
  }
  assert.doesNotMatch(read('.github/workflows/ci.yml'), /secrets\.TURBO_TOKEN|pull_request_target/);
});

test('production smoke runs after Deploy, on a schedule and on demand, not on every check run', () => {
  const workflow = parse(read('.github/workflows/setup-smoke.yml'));
  assert.deepEqual(Object.keys(workflow.on).sort(), ['schedule', 'workflow_call', 'workflow_dispatch']);
  assert.equal(workflow.jobs['setup-smoke'].if, undefined);
});

test('every CI job is bounded, and the PR watchdog reruns runs an outage leaves queued', () => {
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  for (const [id, job] of Object.entries(jobs)) assert(job['timeout-minutes'] > 0, `${id} must set timeout-minutes`);
  const watchdog = parse(read('.github/workflows/pr-watchdog.yml'));
  assert(watchdog.on.schedule.length > 0);
  assert.equal(watchdog.permissions.actions, 'write');
  assert.match(watchdog.jobs.watch.steps.at(-1).run, /scripts\/pr-watchdog\.mjs/);
});

test('the explicit Node test allocation is disjoint from browser and storage integration coverage', () => {
  assert(read('vitest.workspace.ts').includes('./apps/*/vitest.node.config.ts'), 'workspace and IDE runs must include domain tests');
  const node = JSON.parse(read('apps/camNC/vitest.node-files.json'));
  assert.equal(new Set(node).size, node.length);
  for (const file of node) assert(existsSync(new URL(`apps/camNC/${file}`, root)), file);
  const browser = read('apps/camNC/vitest.config.ts');
  assert.match(browser, /exclude:.*\.\.\.nodeFiles/);
  assert.match(read('apps/camNC/vitest.node.config.ts'), /include: files/);
  assert(!node.some(file => /jobDb|solveCad|workers\//.test(file)), 'platform adapters retain real browser coverage');
  const scripts = JSON.parse(read('apps/camNC/package.json')).scripts;
  for (const task of ['licenses', 'domain', 'worker', 'browser']) assert(scripts.test.includes(`test:${task}`));
});

test('headless workspace packages cannot import app or browser state adapters', () => {
  for (const pkg of ['cad-editor', 'cam-settings']) {
    const manifest = JSON.parse(read(`packages/${pkg}/package.json`));
    assert.deepEqual(Object.keys(manifest.dependencies), [pkg === 'cad-editor' ? '@wbcnc/cad' : '@wbcnc/cam']);
    for (const file of readdirSync(new URL(`packages/${pkg}/src`, root)).filter(file => file.endsWith('.ts'))) {
      const source = read(`packages/${pkg}/src/${file}`);
      for (const match of source.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)) {
        assert(!/^(?:@\/|react(?:-dom)?$|zustand|comlink)|apps\//.test(match[1]), `${pkg}/${file}: ${match[1]}`);
      }
    }
  }
});

test('worker cache includes its schema and migrations while browser tasks exclude worker-only edits', () => {
  const { tasks } = JSON.parse(read('apps/camNC/turbo.json'));
  assert(tasks['test:worker'].inputs.includes('worker/**'));
  assert(tasks['test:worker'].inputs.includes('migrations/**'));
  for (const task of ['test:browser', 'spec:cad']) {
    assert(tasks[task].inputs.includes('$TURBO_DEFAULT$'), 'unknown new app files must invalidate the cache');
    assert(tasks[task].inputs.includes('!worker/**'));
    assert(tasks[task].inputs.includes('!migrations/**'));
  }
});

test('scoped app task caches do not inherit the entire app through a same-package transit node', () => {
  const tasks = ['test:worker', 'test:licenses', 'test:browser', 'spec:cad'];
  const plan = JSON.parse(
    execFileSync(process.execPath, [require.resolve('turbo/bin/turbo'), 'run', ...tasks, '--filter=@wbcnc/camNC', '--dry=json'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    })
  );
  for (const name of tasks) {
    const task = plan.tasks.find(task => task.taskId === `@wbcnc/camNC#${name}`);
    assert(task, name);
    assert(!task.dependencies.includes('@wbcnc/camNC#transit'), `${name} must not hash excluded app sources via transit`);
    assert(task.dependencies.includes('@wbcnc/cad-editor#transit'), 'workspace source dependencies must still invalidate results');
  }
});

test('license validation and distribution builds hash their verifier and canonical application license', () => {
  const plan = JSON.parse(
    execFileSync(
      process.execPath,
      [require.resolve('turbo/bin/turbo'), 'run', 'test:licenses', 'build', '--filter=@wbcnc/camNC', '--dry=json'],
      { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
    )
  );
  for (const name of ['test:licenses', 'build']) {
    const task = plan.tasks.find(task => task.taskId === `@wbcnc/camNC#${name}`);
    const inputs = Object.keys(task.inputs);
    assert(
      inputs.some(file => file.endsWith('e2e/cad/check-distribution.mjs')),
      `${name} must hash its verifier`
    );
    assert(
      inputs.some(file => /(?:^|\/)LICENSE$/.test(file)),
      `${name} must hash the root license`
    );
  }
});

test('package and fast-task input overrides retain the shared timing reporter', () => {
  const plan = JSON.parse(
    execFileSync(
      process.execPath,
      [require.resolve('turbo/bin/turbo'), 'run', 'test', 'test:fast', '--filter=@wbcnc/cam', '--filter=@wbcnc/camNC', '--dry=json'],
      { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
    )
  );
  for (const id of ['@wbcnc/cam#test', '@wbcnc/camNC#test:fast']) {
    const task = plan.tasks.find(task => task.taskId === id);
    assert(
      Object.keys(task.inputs).some(file => file.endsWith('scripts/test-timings.mjs')),
      `${id} must hash its timing reporter`
    );
  }
});

test('all workflows use maintained Node.js 24 action releases', () => {
  // Verified against each action's action.yml; cache subactions share the same release.
  const minimumMajor = {
    'actions/checkout': 7,
    'actions/setup-node': 7,
    'actions/cache': 6,
    'pnpm/action-setup': 6,
    'actions/setup-python': 7,
    'actions/upload-artifact': 7,
    'actions/download-artifact': 8,
  };
  const files = [
    ...readdirSync(new URL('.github/workflows/', root))
      .filter(file => /\.ya?ml$/.test(file))
      .map(file => `workflows/${file}`),
    'actions/install-dependencies/action.yml',
  ];
  for (const file of files) {
    const parsed = parse(read(`.github/${file}`));
    const workflow = parsed.jobs ? parsed : { jobs: { [parsed.name]: parsed.runs } };
    assert.doesNotMatch(JSON.stringify(workflow), /ubuntu-latest/, `${file}: pin Linux runners to avoid unplanned OS migrations`);
    for (const [id, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.uses) continue;
        assert(
          !step.uses.startsWith('seanmiddleditch/gha-setup-ninja@'),
          `${file} ${id}: use hosted Ninja instead of the Node.js 20 installer`
        );
        const [action, version] = step.uses.split('@');
        const repository = action.split('/').slice(0, 2).join('/');
        if (!(repository in minimumMajor)) continue;
        const major = /^v(\d+)(?:\.|$)/.exec(version);
        assert(
          major && Number(major[1]) >= minimumMajor[repository],
          `${file} ${id}: ${step.uses} must use a maintained Node.js 24 release`
        );
      }
    }
  }
});

test('desktop builds run nightly and on demand, not on every merge, and skip a night with no app change', () => {
  const workflow = parse(read('.github/workflows/desktop.yml'));
  assert.equal(workflow.on.push, undefined);
  assert(workflow.on.schedule?.length && 'workflow_dispatch' in workflow.on);
  const pick = workflow.jobs.platforms.steps.find(step => step.id === 'pick');
  assert.match(pick.run, /releases\/latest/);
  assert.equal(workflow.jobs.build.if, "needs.platforms.outputs.include != '[]'");
});

test('every CI test run reports its results to Mergify, and fork PRs without the key skip the uploads', () => {
  const { jobs } = parse(read('.github/workflows/ci.yml'));
  const testRun = step =>
    /\bvitest\s+run\b|turbo-shared-cache\.mjs run|test:performance/.test(step.run ?? '') && !/\b(?:spec:cad|build)\b/.test(step.run ?? '');
  for (const [id, job] of Object.entries(jobs)) {
    for (const [index, step] of job.steps?.entries() ?? []) {
      if (testRun(step)) assert(step.env?.MERGIFY_TOKEN, `${id} ${step.name}: Vitest needs MERGIFY_TOKEN`);
      const junit = /--test-reporter-destination=(test-results\/junit\/[\w.-]+)/.exec(step.env?.NODE_OPTIONS ?? '')?.[1];
      const uploads = job.steps.filter(other => other.uses?.startsWith('mergifyio/gha-mergify-ci@'));
      if (!junit) continue;
      assert(
        uploads.some(upload => upload.with.report_path.endsWith(junit)),
        `${id} ${step.name}: no upload of ${junit}`
      );
      assert(
        job.steps.slice(0, index).some(other => other.run?.startsWith('mkdir -p') && other.run.endsWith(dirname(junit))),
        `${id} ${step.name}: node --test does not create ${dirname(junit)}`
      );
    }
    for (const upload of job.steps?.filter(step => step.uses?.startsWith('mergifyio/gha-mergify-ci@')) ?? []) {
      assert.equal(job.env?.HAS_MERGIFY_TOKEN, "${{ secrets.MERGIFY_TOKEN != '' }}", `${id}: uploads need the key guard`);
      assert.match(upload.if, /^\(success\(\) \|\| failure\(\)\) && .*env\.HAS_MERGIFY_TOKEN == 'true' && hashFiles\('/);
      assert(upload.with.job_name && upload.with.test_step_outcome, `${id} ${upload.name}`);
    }
  }
  const configs = ['apps', 'packages'].flatMap(dir =>
    readdirSync(new URL(`${dir}/`, root)).flatMap(pkg => {
      const scripts = existsSync(new URL(`${dir}/${pkg}/package.json`, root))
        ? (JSON.parse(read(`${dir}/${pkg}/package.json`)).scripts ?? {})
        : {};
      if (!Object.values(scripts).some(script => /\bvitest\b/.test(script))) return [];
      const files = readdirSync(new URL(`${dir}/${pkg}/`, root)).filter(file => /^vitest\..*config\.ts$/.test(file));
      assert(files.length, `${dir}/${pkg} runs Vitest without a config that adds the Mergify reporter`);
      return files.map(file => `${dir}/${pkg}/${file}`);
    })
  );
  for (const file of configs) {
    // The fast set merges the browser config, so it keeps its reporters.
    // The Workers pool cannot load the reporter's runner setup, so those suites write a JUnit report for an upload step.
    if (!file.endsWith('vitest.fast.config.ts'))
      assert.match(read(file), /'@mergifyio\/vitest'|outputFile: \{ junit: 'test-results\/junit\/worker\.xml' \}/, file);
  }
});

test('Deploy ships production only from main pushes and previews only same-repository PRs', () => {
  const workflow = parse(read('.github/workflows/deploy.yml'));
  assert.deepEqual(workflow.on.push.branches, ['main']);
  const { 'deploy-mcp': deployMcp, deploy, 'setup-smoke': smoke } = workflow.jobs;
  assert.equal(deployMcp.if, "github.event_name == 'push'");
  assert.equal(deploy.needs, 'deploy-mcp');
  const expr = deploy.if.replaceAll('needs.deploy-mcp.', "needs['deploy-mcp'].");
  const evaluate = new Function('github', 'startsWith', 'always', 'cancelled', 'needs', `return (${expr});`);
  const runs = (github, { mcpResult = 'success', isCancelled = false } = {}) =>
    evaluate(
      { repository: 'plainoss/camNC', ...github },
      (value, prefix) => value.startsWith(prefix),
      () => true,
      () => isCancelled,
      { 'deploy-mcp': { result: mcpResult } }
    );
  const pr = (head, repo = 'plainoss/camNC') => ({
    event_name: 'pull_request',
    head_ref: head,
    event: { pull_request: { head: { repo: { full_name: repo } } } },
  });
  assert.equal(runs({ event_name: 'push' }), true);
  assert.equal(runs({ event_name: 'push' }, { mcpResult: 'skipped' }), true);
  assert.equal(runs({ event_name: 'push' }, { mcpResult: 'failure' }), false, 'camnc must wait for camnc-mcp');
  assert.equal(runs({ event_name: 'push' }, { mcpResult: 'cancelled' }), false);
  assert.equal(runs({ event_name: 'push' }, { isCancelled: true }), false);
  assert.equal(runs(pr('feat/x'), { mcpResult: 'skipped' }), true);
  assert.equal(runs(pr('feat/x', 'someone/camNC'), { mcpResult: 'skipped' }), false, 'fork PRs have no token');
  assert.equal(runs(pr('mergify/merge-queue/abc'), { mcpResult: 'skipped' }), false, 'queue batches are not previewed');
  const step = name => deploy.steps.find(candidate => candidate.name === name);
  assert.equal(step('Deploy production').if, "github.event_name == 'push'");
  assert.match(step('Deploy production').run, /pnpm run deploy$/);
  assert.equal(step('Upload preview version').if, "github.event_name == 'pull_request'");
  assert.match(step('Upload preview version').run, /deploy:preview --preview-alias pr-/);
  assert.match(step('Upload preview version').run, /set -o pipefail/, 'a failed upload must not pass on tee');
  const comment = step('Comment the preview links');
  assert.equal(comment.if, "github.event_name == 'pull_request'");
  assert.match(comment.run, /camnc-preview -->[\s\S]*PATCH/, 'one preview comment, edited on every upload');
  assert.equal(deploy.permissions['pull-requests'], 'write');
  assert.equal(smoke.uses, './.github/workflows/setup-smoke.yml');
  assert.equal(smoke.if, "github.event_name == 'push'");
  assert('workflow_call' in parse(read('.github/workflows/setup-smoke.yml')).on);
});
