#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  launchBrowser,
  captureEvidence,
  defaultArtifactsDir,
} = require('./helpers.cjs');

const FLOWS = [
  require('./flows/01_onboarding_auth.cjs'),
  require('./flows/02_studio_projects_canvases.cjs'),
  require('./flows/03_canvas_authoring_persistence.cjs'),
  require('./flows/04_ai_generation_e2e.cjs'),
  require('./flows/05_realtime_collaboration.cjs'),
  require('./flows/06_share_readonly_revoke.cjs'),
  require('./flows/07_libraries_and_batch.cjs'),
  require('./flows/08_canvas_tools_annotations.cjs'),
  require('./flows/09_canvas_workflows_connections.cjs'),
  require('./flows/10_image_studio_and_utilities.cjs'),
];

function parseArgs(argv) {
  const options = {
    flows: [],
    list: false,
    screenshots: false,
    artifactsDir: defaultArtifactsDir(),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') {
      options.list = true;
    } else if (arg === '--screenshots') {
      options.screenshots = true;
    } else if (arg.startsWith('--flow=')) {
      options.flows.push(...arg.slice('--flow='.length).split(',').filter(Boolean));
    } else if (arg === '--flow' && argv[i + 1]) {
      options.flows.push(...argv[++i].split(',').filter(Boolean));
    } else if (arg.startsWith('--artifacts-dir=')) {
      options.artifactsDir = path.resolve(arg.slice('--artifacts-dir='.length));
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.list) {
    console.log('Available Reroll E2E flows:');
    for (const flow of FLOWS) {
      console.log(`  - ${flow.id}: ${flow.title}`);
    }
    return 0;
  }

  const selected = options.flows.length
    ? FLOWS.filter((flow) => options.flows.includes(flow.id))
    : FLOWS;

  if (selected.length === 0) {
    console.error(`No matching E2E flows for: ${options.flows.join(', ')}`);
    console.error(`Available: ${FLOWS.map((f) => f.id).join(', ')}`);
    return 2;
  }

  const browser = await launchBrowser();
  const results = [];
  const suiteStart = Date.now();

  try {
    for (const flow of selected) {
      const start = Date.now();
      const trackedPages = [];
      const cleanups = [];
      let activeApp = null;

      const registerPage = (page, label, diagnostics, app) => {
        trackedPages.push({ page, label, diagnostics });
        if (app) activeApp = app;
      };

      const addCleanup = (fn) => {
        if (typeof fn === 'function') cleanups.push(fn);
      };

      const runCleanups = async () => {
        while (cleanups.length > 0) {
          const fn = cleanups.pop();
          try {
            await fn();
          } catch (_) {
            // Best-effort teardown so subsequent flows stay isolated.
          }
        }
      };

      const milestone = async (stepName) => {
        if (!options.screenshots) return;
        await captureEvidence({
          artifactsDir: options.artifactsDir,
          flowName: flow.id,
          stepName,
          pages: trackedPages,
          app: activeApp,
        });
      };

      process.stdout.write(`[E2E] Running ${flow.id} — ${flow.title} ...\n`);
      try {
        await flow.run({ browser, registerPage, milestone, addCleanup });
        const durationMs = Date.now() - start;
        results.push({ id: flow.id, title: flow.title, status: 'pass', durationMs });
        process.stdout.write(`  PASS  ${flow.id} (${(durationMs / 1000).toFixed(1)}s)\n`);
      } catch (error) {
        const durationMs = Date.now() - start;
        const evidence = await captureEvidence({
          artifactsDir: options.artifactsDir,
          flowName: flow.id,
          stepName: 'failure',
          pages: trackedPages,
          app: activeApp,
          error,
        });
        results.push({
          id: flow.id,
          title: flow.title,
          status: 'fail',
          durationMs,
          error: String(error?.message || error),
          evidence,
        });
        process.stderr.write(`  FAIL  ${flow.id} (${(durationMs / 1000).toFixed(1)}s): ${error?.message || error}\n`);
        if (evidence.screenshots.length) {
          process.stderr.write(`        Screenshots: ${evidence.screenshots.join(', ')}\n`);
        }
        process.stderr.write(`        Evidence JSON: ${evidence.reportPath}\n`);
      } finally {
        await runCleanups();
      }
    }
  } finally {
    await browser.close();
  }

  const totalMs = Date.now() - suiteStart;
  const failed = results.filter((r) => r.status === 'fail');
  fs.mkdirSync(options.artifactsDir, { recursive: true });
  const summaryPath = path.join(options.artifactsDir, 'summary.json');
  fs.writeFileSync(
    summaryPath,
    JSON.stringify({ totalMs, passed: results.length - failed.length, failed: failed.length, results }, null, 2),
    'utf8'
  );

  console.log('\nE2E Summary:');
  console.log(`  Passed: ${results.length - failed.length} / ${results.length} (${(totalMs / 1000).toFixed(1)}s)`);
  console.log(`  Summary report: ${summaryPath}`);
  return failed.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
