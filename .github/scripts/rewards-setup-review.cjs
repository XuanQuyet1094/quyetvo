'use strict';
const fs = require('node:fs');
const path = require('node:path');
const SSH_STEP = 'Start verified AZDIGI SOCKS5 tunnel';
const BOT_STEP = 'Run selected activities within the configured time limit';
const BUILD_STEP = 'Install browser and build';
const AFFECTED_BUILD_SHA = '8554653841ade2b7368a68fdbd6912423412c65e';
function hasFixedTotpBuild() {
  try {
    const source = fs.readFileSync(path.join(__dirname, 'rewards-totp-freshness.cjs'), 'utf8');
    return source.includes('this.generateTotpCode(totpSecret) // Reject invalid setup keys before waiting.') &&
      source.includes('await waitForFreshTotp(ms => this.bot.utils.wait(ms))');
  } catch { return false; }
}
const timeoutLine = /^ssh: connect to host .+ port .+: Connection timed out$/;
const vnDate = ms => new Date(ms + 7 * 3600000).toISOString().slice(0, 10);

function sshTimeout(text) {
  return String(text).trim().split(/\r?\n/).some(line => timeoutLine.test(line.trim())) &&
    !/Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|invalid format|Load key|Could not resolve hostname/i.test(text);
}

function setupSlot(env) {
  const slot = Number(env.ACCOUNT_SLOT);
  if (![1,2,3,4,5,6].includes(slot) || !/^\d{4}-\d{2}-\d{2}$/.test(env.RUN_DATE || '') ||
      !env.RUNNER_TEMP || !env.REPORT_PATH) throw new Error('Invalid setup failure context');
  return slot;
}

function writeSetupFailure(env, slot, errorCode) {
  // Never overwrite a result from an already-started bot or a different failure stage.
  fs.writeFileSync(env.REPORT_PATH, JSON.stringify({accountId:slot, date:env.RUN_DATE, status:'failed',
    errorCode, initialBalance:null, finalBalance:null,
    pointsEarned:null, readingPoints:0, searchQuota:'unknown',
    diagnostic:{stage:'STARTING', errors:errorCode === 'NETWORK_TIMEOUT' ? ['TIMEOUT'] : []}}), {flag:'wx', mode:0o600});
}

function recordSshFailure(file, env = process.env, allowTimeout = true) {
  const slot = setupSlot(env);
  const raw = fs.readFileSync(file, 'utf8').slice(-65536);
  const folder = path.join(env.RUNNER_TEMP, 'rewards-private');
  fs.mkdirSync(folder, {recursive:true, mode:0o700});
  let safe = require('./rewards-runner.cjs').redactLog(raw, env);
  for (const name of ['AZDIGI_SSH_HOST','AZDIGI_SSH_USER','AZDIGI_SSH_PORT'])
    if (env[name]) safe = safe.split(env[name]).join('[REDACTED SSH]');
  fs.appendFileSync(path.join(folder, `setup-account-${slot}.log`), '\n[SSH] ' + safe + '\n', {mode:0o600});
  const timeout = allowTimeout && sshTimeout(raw);
  writeSetupFailure(env, slot, timeout ? 'NETWORK_TIMEOUT' : 'SETUP_FAILED');
  console.error(timeout ? 'SSH connection timed out. NETWORK_TIMEOUT recorded for daily recovery.' :
    'SSH setup failed; detailed log remains private.');
}

function confirmedSshTimeout(entry, job, text, ctx, mode) {
  if (entry?.status !== 'failed' || entry.errorCode !== 'SETUP_FAILED' || entry.logPath ||
      !/^\d+$/.test(entry.runId || '') || !/^\d+$/.test(entry.runAttempt || '') ||
      job?.conclusion !== 'failure' || String(job.run_id) !== entry.runId ||
      !Number.isSafeInteger(job.id) || job.id < 1) return false;
  const start = Date.parse(entry.startedAt), end = Date.parse(entry.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
      vnDate(start) !== ctx.date || vnDate(end) !== ctx.date) return false;
  const failed = job.steps?.filter(step => step.conclusion === 'failure') || [];
  if (failed.length !== 1 || failed[0].name !== SSH_STEP ||
      job.steps?.find(step => step.name === BOT_STEP)?.conclusion !== 'skipped') return false;
  const lines = String(text).split(/\r?\n/).flatMap(line => {
    const match = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) (.*)$/.exec(line);
    return match ? [{time:Date.parse(match[1]), value:match[2]}] : [];
  });
  // Read only actual Inputs and stderr lines; echoed shell code is not evidence.
  const begin = lines.findIndex(line => line.value === '##[group] Inputs');
  const stop = lines.findIndex((line, index) => index > begin && line.value === '##[endgroup]');
  if (begin < 0 || stop < 0) return false;
  const inputs = lines.slice(begin + 1, stop).map(line => line.value.trim());
  if (!inputs.includes(`account: ${ctx.slot}`) || !inputs.includes(`run_mode: ${mode}`) ||
      !inputs.includes(`run_date: ${ctx.date}`)) return false;
  const errors = lines.filter(line => line.time >= start && line.time <= end).map(line => line.value);
  return sshTimeout(errors.join('\n'));
}

function confirmedTotpBuildFailure(entry, job, text, ctx, mode, oldRun, setupText) {
  if (oldRun?.head_sha !== AFFECTED_BUILD_SHA || !hasFixedTotpBuild() ||
      entry?.status !== 'failed' || entry.errorCode !== 'SETUP_FAILED' || entry.logPath ||
      !/^\d+$/.test(entry.runId || '') || !/^\d+$/.test(entry.runAttempt || '') ||
      job?.conclusion !== 'failure' || String(job.run_id) !== entry.runId) return false;
  const start = Date.parse(entry.startedAt), end = Date.parse(entry.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
      vnDate(start) !== ctx.date || vnDate(end) !== ctx.date) return false;
  const failures = job.steps?.filter(step => step.conclusion === 'failure') || [];
  if (failures.length !== 1 || failures[0].name !== BUILD_STEP ||
      job.steps?.find(step => step.name === BOT_STEP)?.conclusion !== 'skipped') return false;
  const lines = String(text).split(/\r?\n/);
  const inputs = lines.slice(lines.findIndex(line => line.includes('##[group] Inputs')));
  if (!inputs.some(line => line.trim().endsWith(`account: ${ctx.slot}`)) ||
      !inputs.some(line => line.trim().endsWith(`run_mode: ${mode}`)) ||
      !inputs.some(line => line.trim().endsWith(`run_date: ${ctx.date}`))) return false;
  const privateLines = String(setupText).split(/\r?\n/);
  return privateLines.some(line => line.includes('✖ ported TOTP handler rejects a six-digit code used as a setup secret')) &&
    privateLines.some(line => line.includes("TypeError: Cannot read properties of undefined (reading 'wait')")) &&
    privateLines.some(line => /ℹ fail 1\b/.test(line));
}

async function selectionView(state, ctx, fetchFn = fetch, env = process.env) {
  if (!['retry','reconcile'].includes(ctx.mode) || state?.date !== ctx.date || state.accountId !== ctx.slot ||
      !env.GITHUB_TOKEN || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY || '')) return state;
  // Only the old morning classification needs repair; daily retry/reconcile claims stay consumed.
  const entry = state.morning;
  if (state.retry || entry?.status !== 'failed' || entry.errorCode !== 'SETUP_FAILED' || entry.logPath ||
      !/^\d+$/.test(entry.runId || '') || !/^\d+$/.test(entry.runAttempt || '')) return state;
  const api = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}`;
  const options = () => ({headers:{Authorization:`Bearer ${env.GITHUB_TOKEN}`, Accept:'application/vnd.github+json'},
    signal:AbortSignal.timeout(20000)});
  try {
    const response = await fetchFn(`${api}/actions/runs/${entry.runId}/attempts/${entry.runAttempt}/jobs?per_page=100`, options());
    if (!response.ok) throw new Error('Jobs unavailable');
    const data = await response.json();
    if (!Array.isArray(data.jobs) || !Number.isSafeInteger(data.total_count) ||
        data.total_count > 100 || data.total_count !== data.jobs.length) throw new Error('Incomplete job evidence');
    const candidates = data.jobs.filter(job => job.conclusion === 'failure' &&
      String(job.run_id) === entry.runId && job.steps?.some(step =>
        [SSH_STEP, BUILD_STEP].includes(step.name) && step.conclusion === 'failure'));
    if (candidates.length > 6) throw new Error('Unexpected job evidence');
    for (const job of candidates) {
      if (!Number.isSafeInteger(job.id) || job.id < 1) continue;
      const logs = await fetchFn(`${api}/actions/jobs/${job.id}/logs`, options());
      if (!logs.ok) throw new Error('SSH evidence unavailable');
      const text = await logs.text();
      if (text.length > 2 * 1024 * 1024) throw new Error('Oversized SSH evidence');
      if (confirmedSshTimeout(entry, job, text, ctx, 'morning')) {
        console.log('Confirmed earlier SSH timeout before bot startup; one daily recovery is eligible.');
        return {...state, morning:{...entry, errorCode:'NETWORK_TIMEOUT', retryable:true, setupNotStarted:true}};
      }
      const setupPath = `setup-logs/${ctx.date}/account-${ctx.slot}-run-${entry.runId}-attempt-${entry.runAttempt}.log`;
      if (job.steps?.some(step => step.name === BUILD_STEP && step.conclusion === 'failure') &&
          entry.setupLogPath === setupPath && env.REWARDS_STATE_TOKEN &&
          /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.REWARDS_PRIVATE_REPO || '') && hasFixedTotpBuild()) {
        const run = await fetchFn(`${api}/actions/runs/${entry.runId}`, options());
        if (!run.ok) throw new Error('Original run unavailable');
        const privateResponse = await fetchFn(`https://api.github.com/repos/${env.REWARDS_PRIVATE_REPO}/contents/${setupPath}?ref=rewards-state`,
          {headers:{Authorization:`Bearer ${env.REWARDS_STATE_TOKEN}`,Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(20000)});
        if (!privateResponse.ok) throw new Error('Private setup evidence unavailable');
        const privateFile = await privateResponse.json();
        if (privateFile.encoding !== 'base64' || typeof privateFile.content !== 'string' ||
            privateFile.content.length > 2 * 1024 * 1024) throw new Error('Invalid private setup evidence');
        const setupText = Buffer.from(privateFile.content, 'base64').toString('utf8');
        if (confirmedTotpBuildFailure(entry, job, text, ctx, 'morning', await run.json(), setupText)) {
        console.log('Confirmed prior TOTP build-test regression before bot startup; one daily recovery is eligible.');
        return {...state, morning:{...entry, errorCode:'BUILD_TEST_REGRESSION', retryable:true, setupNotStarted:true}};
        }
      }
    }
  } catch {
    console.warn('Earlier setup failure could not be verified; recovery eligibility unchanged.');
  }
  return state;
}
module.exports = {sshTimeout, recordSshFailure, confirmedSshTimeout, confirmedTotpBuildFailure, selectionView};
if (require.main === module) {
  if (process.argv[2] === 'record-http-500') {
    try { writeSetupFailure(process.env, setupSlot(process.env), 'HTTP_500'); }
    catch { process.exitCode = 1; }
  } else if (process.argv[2] !== 'record-ssh') process.exitCode = 1;
  else try { recordSshFailure(process.argv[3], process.env, process.argv[4] === 'timeout'); }
  catch { console.error('SSH failure receipt could not be recorded; no recovery was authorized.'); process.exitCode = 1; }
}
