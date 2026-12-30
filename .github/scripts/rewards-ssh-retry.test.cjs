'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {stateResult, eligible} = require('./rewards-state.cjs');

const workflow = fs.readFileSync(path.join(__dirname, '../workflows/rewards-account.yml'), 'utf8');
const step = workflow.split('- name: Start verified AZDIGI SOCKS5 tunnel')[1].split('\n      - name:')[0];
const script = step.slice(step.indexOf('          umask 077')).replace(/^          /gm, '')
  .replaceAll('node automation/.github/scripts/rewards-setup-review.cjs',
    'node ' + JSON.stringify(path.join(__dirname, 'rewards-setup-review.cjs')));
const mock = `
n=0
sleep() { echo "wait-$1" >> events; }
ssh() {
  n=$((n+1))
  echo ssh >> events
  if [ "$n" = 1 ]; then result=$FIRST; else result=$SECOND; fi
  case "$result" in
    ok) return 0 ;;
    timeout) printf 'ssh: connect to host test.invalid port 2222: Connection timed out\\r\\n' >&2 ;;
    refused) echo 'ssh: connect to host test.invalid port 2222: Connection refused' >&2 ;;
    auth) echo 'user@test.invalid: Permission denied (publickey).' >&2 ;;
    hostkey) echo 'Host key verification failed.' >&2 ;;
    dns) echo 'Could not resolve hostname test.invalid' >&2 ;;
    ambiguous) printf 'ssh: connect to host test.invalid port 2222: Connection timed out\\nPermission denied\\n' >&2 ;;
    wrongcode) echo 'ssh: connect to host test.invalid port 2222: Connection timed out' >&2; return 1 ;;
    *) return 99 ;;
  esac
  return 255
}
curl() {
  case "$*" in
    *https://rewards.bing.com/*) url=rewards ;;
    *https://www.bing.com/*) url=bing ;;
    *) return 98 ;;
  esac
  echo "$url" >> events
  if [ "$url" = "$FAIL_URL" ]; then
    if [[ $HTTP_CODE == once ]]; then
      HTTP_CODE=500
      if [[ -f already-failed ]]; then printf '200'; return 0; fi
      touch already-failed
    fi
    printf '%s' "$HTTP_CODE"
    return "$CURL_EXIT"
  fi
  printf '200'
}
`;

function simulate(t, first, second = '', failUrl = '', httpCode = '000', curlExit = 28, existing = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-test-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const report = path.join(dir,'receipt.json');
  if (existing) fs.writeFileSync(report, JSON.stringify(existing));
  const env = {HTTP_CODE:httpCode, CURL_EXIT:String(curlExit), PATH:process.env.PATH, HOME:dir, RUNNER_TEMP:dir, REPORT_PATH:report,
    ACCOUNT_SLOT:'4', RUN_DATE:'2026-12-16', AZDIGI_SSH_HOST:'test.invalid',
    AZDIGI_SSH_PORT:'2222', AZDIGI_SSH_USER:'user', FIRST:first, SECOND:second, FAIL_URL:failUrl};
  const result = spawnSync('bash',['-eo','pipefail'],{cwd:dir,env,timeout:5000,encoding:'utf8',
    input:mock + script + '\necho ready >> events\n'});
  assert.ifError(result.error);
  assert.doesNotMatch(result.stderr + result.stdout,/test\.invalid|2222|publickey/);
  assert.ok(!fs.existsSync(path.join(dir,'azdigi-ssh-error.log')));
  const log = path.join(dir,'rewards-private','setup-account-4.log');
  if (fs.existsSync(log)) assert.doesNotMatch(fs.readFileSync(log,'utf8'), /test\.invalid|2222/);
  return [result.status, fs.readFileSync(path.join(dir,'events'),'utf8').trim().split('\n'),
    fs.existsSync(report) ? JSON.parse(fs.readFileSync(report,'utf8')) : null];
}

test('one 120s SSH connection retry fits the seven minute step, with both HTTPS gates', t => {
  assert.match(step,/timeout-minutes: 7\b/);
  for (const flag of ['ConnectTimeout=120','ExitOnForwardFailure=yes','StrictHostKeyChecking=yes',
    'BatchMode=yes','IdentitiesOnly=yes','--max-time 45','--proxy socks5h://127.0.0.1:1080']) assert.ok(step.includes(flag));
  assert.deepEqual(simulate(t,'ok'), [0,['ssh','rewards','bing','ready'],null]);
  assert.deepEqual(simulate(t,'timeout','ok'), [0,['ssh','wait-15','ssh','rewards','bing','ready'],null]);
  assert.deepEqual(simulate(t,'timeout','ok','bing'), [28,['ssh','wait-15','ssh','rewards','bing'],null]);
  assert.deepEqual(simulate(t,'ok','','rewards'), [28,['ssh','rewards'],null]);
});

test('two timeouts preserve the SSH exit code and a single daily recovery', t => {
  const [status,events,receipt] = simulate(t,'timeout','timeout');
  assert.equal(status,255);
  assert.deepEqual(events,['ssh','wait-15','ssh']);
  assert.equal(receipt.errorCode,'NETWORK_TIMEOUT');
  assert.equal(receipt.readingPoints,0);
  assert.equal(receipt.pointsEarned,null);
  const state = {schema:1,date:receipt.date,accountId:receipt.accountId,morning:stateResult(receipt)};
  assert.equal(eligible(state,state.date,4),true);
  assert.equal(eligible({...state,retry:{status:'running'}},state.date,4),false);
  assert.equal(eligible({...state,test:{status:'failed',errorCode:'ACCOUNT_LOCKED'}},state.date,4),false);
});

test('non-timeout errors and mixed failures never acquire a timeout receipt', t => {
  for (const error of ['auth','hostkey','dns','refused','ambiguous','wrongcode']) {
    for (const firstTimeout of [false,true]) {
      const [status,events,receipt] = firstTimeout ? simulate(t,'timeout',error) : simulate(t,error);
      assert.equal(status,error === 'wrongcode' ? 1 : 255);
      assert.deepEqual(events,firstTimeout ? ['ssh','wait-15','ssh'] : ['ssh']);
      assert.equal(receipt.errorCode,'SETUP_FAILED');
      assert.equal(stateResult(receipt).retryable,false);
    }
  }
});

test('only a confirmed HTTP 500 before startup allows one daily retry', t => {
  assert.ok(step.includes("--write-out '%{http_code}'"));
  for (const url of ['rewards','bing']) {
    const [status,events,receipt] = simulate(t,'ok','',url,'500',22);
    assert.equal(status,22);
    const first = url === 'rewards' ? ['ssh','rewards'] : ['ssh','rewards','bing'];
    assert.deepEqual(events,[...first,'wait-5',url]);
    assert.deepEqual(simulate(t,'ok','',url,'once',22),
      [0,[...first,'wait-5',url,...(url === 'rewards' ? ['bing'] : []),'ready'],null]);
    assert.equal(receipt.errorCode,'HTTP_500');
    assert.equal(receipt.status,'failed');
    assert.equal(receipt.readingPoints,0);
    assert.equal(receipt.pointsEarned,null);
    const state = {schema:1,date:receipt.date,accountId:receipt.accountId,morning:stateResult(receipt)};
    assert.equal(eligible(state,'2026-12-16',4),true);
    assert.equal(eligible({...state,retry:{status:'failed'}},state.date,4),false);
    assert.equal(eligible({...state,test:{status:'failed',errorCode:'ACCOUNT_LOCKED'}},state.date,4),false);
  }
});

test('other curl failures stay unchanged and a receipt is never overwritten', t => {
  for (const [code,exit] of [['403',22],['503',22],['000',22],['500',28]]) {
    assert.deepEqual(simulate(t,'ok','','rewards',code,exit),[exit,['ssh','rewards'],null]);
  }
  const existing = {status:'completed',pointsEarned:17};
  assert.deepEqual(simulate(t,'ok','','bing','500',22,existing),[22,['ssh','rewards','bing','wait-5','bing'],existing]);
});
