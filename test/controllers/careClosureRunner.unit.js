'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const gitBash = [
  process.env.RESTORE_TEST_BASH,
  process.env.GIT_BASH_PATH,
  'D:\\Program Files\\Git\\bin\\bash.exe',
  'D:\\Program Files\\Git\\usr\\bin\\bash.exe',
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files\\Git\\usr\\bin\\bash.exe'
].find(candidate => candidate && fs.existsSync(candidate));
const bash = process.platform === 'win32' ? gitBash : 'bash';
if (!bash) throw new Error('Git Bash is required for Care closure shell tests');

const sourceRoot = path.resolve(__dirname, '../../deploy');

function toGitPath(file) {
  const normalized = file.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized)) return `/${normalized[0].toLowerCase()}${normalized.slice(2)}`;
  return normalized;
}

function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cboard-care-closure-test-'));
  const scripts = path.join(root, 'deploy', 'scripts');
  const environment = path.join(root, 'deploy', '.env.care');
  const log = path.join(root, 'docker.log');
  const bashEnv = path.join(root, 'bash.env');
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(log, '');
  fs.writeFileSync(environment, [
    `DEPLOYMENT_PROJECT_NAME=${options.project || 'cboard-care-test'}`,
    `CARE_CLOSURE_WORKER_ENABLED=${options.workerEnabled === false ? 'false' : 'true'}`,
    'MONGO_URL=mongodb://worker:secret@example.invalid/care?replicaSet=care-rs',
    'MONGO_PASSWORD=do-not-print-this',
    ''
  ].join('\n'));
  for (const name of ['run-care-closure.sh', 'docker-runtime.sh']) {
    fs.copyFileSync(path.join(sourceRoot, 'scripts', name), path.join(scripts, name));
  }
  require('../helpers/stubCareEnvironment')(scripts);
  fs.writeFileSync(bashEnv, `
flock() { [[ "$FAKE_API_STATE" != "maintenance-busy" ]]; }
docker() {
  printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
  if [[ "\${1:-}" == "info" ]]; then return 0; fi
  if [[ "$*" == *"ps --filter"* ]]; then
    case "\${FAKE_API_STATE:-healthy}" in
      healthy|tools-missing|worker-success|worker-failed|worker-timeout|lock-busy) echo api-fixed-id ;;
      multiple) printf 'api-one\\napi-two\\n' ;;
      wrong-label|unhealthy) echo api-fixed-id ;;
      *) ;;
    esac
    return 0
  fi
  if [[ "$*" == *"inspect --format"* ]]; then
    case "\${FAKE_API_STATE:-healthy}" in
      wrong-label) echo 'cboard-care-other|api|running|healthy' ;;
      unhealthy) echo 'cboard-care-test|api|running|starting' ;;
      stopped) echo 'cboard-care-test|api|exited|healthy' ;;
      *) echo 'cboard-care-test|api|running|healthy' ;;
    esac
    return 0
  fi
  if [[ "$*" == *"exec "* && "$*" == *"command -v timeout"* ]]; then
    [[ "\${FAKE_API_STATE:-healthy}" != "tools-missing" ]]
    return $?
  fi
  if [[ "$*" == *"exec "*"flock -n /tmp/care-closure-worker.lock"* ]]; then
    case "\${FAKE_API_STATE:-healthy}" in
      worker-failed) return 2 ;;
      worker-timeout) return 124 ;;
      lock-busy) return 1 ;;
      *) return 0 ;;
    esac
  fi
  echo "unexpected docker command: $*" >&2
  return 19
}
`);
  return {
    root,
    bashEnv,
    environment,
    log,
    script: path.join(scripts, 'run-care-closure.sh'),
    project: options.project || 'cboard-care-test'
  };
}

function run(f, options = {}) {
  return spawnSync(bash, [toGitPath(f.script), toGitPath(f.environment)], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: {
      ...process.env,
      BASH_ENV: f.bashEnv,
      FAKE_ENV: toGitPath(f.environment),
      FAKE_DOCKER_LOG: f.log,
      FAKE_API_STATE: options.apiState || 'healthy'
    }
  });
}

function output(result, f) {
  return `${result.stdout || ''}\n${result.stderr || ''}\n${result.error ? result.error.stack || result.error.message : ''}\nDocker log:\n${fs.readFileSync(f.log, 'utf8')}`;
}

function log(f) {
  return fs.readFileSync(f.log, 'utf8').trim().split(/\r?\n/).filter(Boolean);
}

function assertNoExec(f) {
  assert.doesNotMatch(log(f).join('\n'), /exec /);
}

describe('run-care-closure.sh gates', function() {
  it('refuses closure before Docker access when backup holds the maintenance lock', function() {
    const f = fixture();
    try {
      const result = run(f, { apiState: 'maintenance-busy' });
      assert.notStrictEqual(result.status, 0);
      if (result.error) throw result.error;
      assert.match(result.stderr, /maintenance is busy/);
      assert.strictEqual(fs.readFileSync(f.log, 'utf8'), '');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('rejects non-Care project identity without Docker access', function() {
    const f = fixture({ project: 'cboard-api-private' });
    try {
      const result = run(f);
      assert.notStrictEqual(result.status, 0);
      assert.match(output(result, f), /dedicated cboard-care/);
      assert.strictEqual(fs.readFileSync(f.log, 'utf8'), '');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it('requires explicit closure worker enablement', function() {
    const f = fixture({ workerEnabled: false });
    try {
      const result = run(f);
      assert.notStrictEqual(result.status, 0);
      assert.match(output(result, f), /CARE_CLOSURE_WORKER_ENABLED/);
      assert.strictEqual(fs.readFileSync(f.log, 'utf8'), '');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it('honors restore hold before Docker discovery', function() {
    const f = fixture();
    try {
      fs.writeFileSync(path.join(f.root, 'deploy', `.restore-security-review-required.${f.project}`), 'review required');
      const result = run(f);
      assert.notStrictEqual(result.status, 0);
      assert.match(output(result, f), /Restore security review required/);
      assert.strictEqual(fs.readFileSync(f.log, 'utf8'), '');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  for (const [apiState, expected] of [
    ['stopped', /No running Care API/],
    ['multiple', /exactly one/],
    ['wrong-label', /identity or health/],
    ['unhealthy', /identity or health/]
  ]) {
    it(`rejects API state ${apiState} before worker exec`, function() {
      const f = fixture();
      try {
        const result = run(f, { apiState });
        assert.notStrictEqual(result.status, 0);
        assert.match(output(result, f), expected);
        assertNoExec(f);
      } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
    });
  }

  it('fails closed when container utilities are unavailable', function() {
    const f = fixture();
    try {
      const result = run(f, { apiState: 'tools-missing' });
      assert.notStrictEqual(result.status, 0);
      assert.match(output(result, f), /lacks timeout or flock/);
      assert.doesNotMatch(log(f).join('\n'), /flock -n/);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
});

describe('run-care-closure.sh worker execution', function() {
  for (const [apiState, expectedStatus] of [
    ['healthy', 0],
    ['worker-failed', 2],
    ['worker-timeout', 124],
    ['lock-busy', 1]
  ]) {
    it(`executes existing worker and preserves ${apiState} status`, function() {
      const f = fixture();
      try {
        const result = run(f, { apiState });
        assert.strictEqual(result.status, expectedStatus, output(result, f));
        const joined = log(f).join('\n');
        assert.match(joined, /exec api-fixed-id/);
        assert.match(joined, /flock -n \/tmp\/care-closure-worker\.lock/);
        assert.match(joined, /timeout --signal=TERM --kill-after=5s 90s node --max-old-space-size=128 \/opt\/cboard-api\/scripts\/runCareClosureWorker\.js/);
        assert.doesNotMatch(joined, /compose (build|up|run)/);
        assert.doesNotMatch(output(result, f), /do-not-print-this|worker:secret/);
      } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
    });
  }
});
