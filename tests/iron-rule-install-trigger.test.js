import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stageHookHome } from './helpers/hook-home.js';

import {
  detectCommandTrigger,
  detectTriggerFromContext,
  ruleMatchesTrigger,
  TRIGGER_TAG_ALIASES,
} from '../shared/helpers.js';

/**
 * v1.26.132 — the two rules that exist to catch a bad install could never fire during one.
 *
 * The trigger gate recognised four command shapes: git commit/reset/rebase/merge, git push,
 * rm/rmdir/drop, and the deploy family. Nothing else reached the rule lookup at all.
 *
 * Measured on this account 2026-08-10, where all four rules were tagged by their author:
 *
 *   IR-001  換金鑰／切換帳號後，必須自己開設定檔確認值真的變了   trigger:install setup config api_key
 *   IR-002  set -e 腳本裡的 2>/dev/null 是紅旗                     trigger:install script shell debug
 *   IR-003  失敗處理不能毀掉診斷線索                               trigger:cleanup 回滾 還原  → fires
 *   IR-004  回我話要用白話中文                                     trigger:reply language  (Stop hook)
 *
 * `bash install.sh --api-key <k>` produced no output whatsoever. So IR-001 — a rule whose
 * entire content is "the install script saying it succeeded does not count, go and verify" —
 * was silent during exactly the operation it names. The tags were not wrong; no trigger
 * accepted them.
 *
 * `npm install` is deliberately excluded below. A gate that fires on every dependency
 * install is a gate the user learns to scroll past, and the rules here are about
 * credentials and install scripts, not about fetching packages.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

/** Rules shaped like the ones this defect was measured against. */
const RULES_RESPONSE = {
  data: [
    {
      code: 'IR-001',
      title: '換金鑰／切換帳號後，必須自己開設定檔確認值真的變了',
      tags: ['trigger:換金鑰', 'trigger:install', 'trigger:setup', 'trigger:config', 'trigger:api_key'],
    },
    {
      code: 'IR-002',
      title: 'set -e 腳本裡的 2>/dev/null 是紅旗',
      tags: ['trigger:debug', 'trigger:shell', 'trigger:script', 'trigger:install'],
    },
    {
      code: 'IR-999',
      title: 'a rule about deleting things, which an install must not drag in',
      tags: ['trigger:delete'],
    },
  ],
};

describe('v1.26.132 — install and credential commands reach the rule lookup', () => {
  describe('detectCommandTrigger', () => {
    for (const command of [
      'bash install.sh',
      './install.sh --api-key abc123',
      'bash ~/.ownmind/scripts/update.sh',
      'bash setup.sh',
      'export OWNMIND_API_KEY=abc',
    ]) {
      it(`classifies as install: ${command}`, () => {
        assert.equal(detectCommandTrigger(command), 'install',
          'this is the operation IR-001 and IR-002 were written for');
      });
    }

    for (const command of [
      'npm install',
      'npm install --save-dev vitest',
      'pip install requests',
      'ls -la',
      'cat package.json',
    ]) {
      it(`does not classify as install: ${command}`, () => {
        assert.notEqual(detectCommandTrigger(command), 'install',
          'a gate that fires on every dependency install is one the user stops reading');
      });
    }

    // v1.30.29 — a search for the word is not the operation. Measured 2026-09-27: a grep of
    // session logs for "Install / credentials" put IR-001 and IR-002 in front of a command
    // that installed nothing and touched no key.
    for (const command of [
      'grep -rn "credentials" src/',
      'cd /c/om-work/om && grep -n "OWNMIND_API_KEY" hooks/lib/credentials.js',
      'rg API_KEY shared/',
      'git grep -n credential',
      'grep -n "install" scripts/install.sh | head -5',
      'Select-String -Pattern API_KEY -Path .env',
    ]) {
      it(`a search is not an install: ${command}`, () => {
        assert.notEqual(detectCommandTrigger(command), 'install',
          'finding a word in a file does not change a key or run an installer');
      });
    }

    // v1.30.33 — reading the script is not running it. Measured 2026-09-28: `sed -n 285,320p
    // scripts/update.sh` put IR-001 and IR-002 in front of a command that only printed lines.
    // The name alone matched anywhere on the line, so every look at the installer was an install.
    for (const command of [
      'cat install.sh',
      'sed -n 285,320p scripts/update.sh',
      'head -20 scripts/update.sh',
      'wc -l install.sh install.ps1',
      'less install.sh',
      'diff install.sh install.ps1',
      'git diff HEAD~1 -- install.sh',
      'git log --oneline -- scripts/update.sh',
      'chmod +x install.sh',
      'code install.ps1',
      'cd ~/.ownmind && sed -n 1,40p install.sh; grep -n HOOK install.sh',
    ]) {
      it(`reading the installer is not an install: ${command}`, () => {
        assert.notEqual(detectCommandTrigger(command), 'install',
          'the script was looked at, not run');
      });
    }

    // …while every way the script is actually started still is.
    for (const command of [
      'sh install.sh',
      'bash -x install.sh --api-key abc',
      '. ./install.sh',
      'source scripts/setup.sh',
      'sudo bash install.sh',
      'sudo ./install.sh',
      'OWNMIND_API_URL=x bash install.sh',
      'cd ~/.ownmind && git pull --rebase && cd mcp && npm install && bash ~/.ownmind/scripts/update.sh',
      '~/.ownmind/scripts/update.sh 2>&1 | tee /tmp/u.log',
      '/c/Users/Vin/.ownmind/install.sh',
      'powershell -ExecutionPolicy Bypass -File install.ps1',
      'pwsh -File .\\install.ps1',
      '& "C:\\Users\\Vin\\.ownmind\\install.ps1" -ApiKey abc',
      '.\\install.ps1',
      'cmd /c setup.bat',
      'timeout 120 bash install.sh',
      'nohup ./bootstrap.sh',
      'curl -fsSL https://example.com/install.sh | bash',
      'curl -fsSL https://example.com/install.sh | sudo sh -s -- --api-key abc',
      'bash <(curl -fsSL https://example.com/install.sh)',
      'iwr https://example.com/install.ps1 | iex',
    ]) {
      it(`running the installer is an install: ${command}`, () => {
        assert.equal(detectCommandTrigger(command), 'install');
      });
    }

    for (const command of [
      'grep -q API_KEY .env && bash install.sh',
      'grep -q API_KEY .env || echo "OWNMIND_API_KEY=abc" >> .env',
    ]) {
      it(`a search beside the real thing still counts: ${command}`, () => {
        assert.equal(detectCommandTrigger(command), 'install',
          'only the search part is set aside, not the whole command');
      });
    }

    // Naming a key is not changing one. Until this was measured, any mention of an API key or of
    // credentials outside a search made the command an install, and the rule about checking a
    // key change was put in front of commands that changed nothing.
    describe('a command that only reads or uses a key', () => {
      for (const command of [
        // The first four were pinned as installs. Each one sends, prints or reads a key that is
        // already there; none of them leaves the machine holding a different one.
        'curl -H "Authorization: Bearer $API_KEY" https://example.com/api',
        'curl -H "X-API-KEY: k" https://x/api',
        'echo $OWNMIND_API_KEY | grep sk-',
        'cat ~/.ownmind/credentials | grep token',
        // Taking the key away from one run, or handing one to it, ends with the run.
        'env -u OWNMIND_API_KEY -u OWNMIND_API_URL node --test tests/a.test.js',
        'env -u OWNMIND_API_KEY npm test > /tmp/test-output.txt 2>&1',
        'unset OWNMIND_API_KEY OWNMIND_API_URL',
        'printenv OWNMIND_API_KEY',
        'OWNMIND_API_KEY=abc node mcp/index.js',
        'OWNMIND_API_URL=http://127.0.0.1:9 OWNMIND_API_KEY=abc timeout 30 node mcp/index.js > /tmp/out.log 2>&1',
        'ssh build-host "systemd-run --user -E APP_API_KEY=$K ./run-once.sh"',
        'echo "OWNMIND_API_KEY is ${#OWNMIND_API_KEY} characters long"',
        // Code handed to an interpreter that reads a key, or only says the word.
        "python3 - <<'PY'\nimport json, os\nkey = json.load(open(os.path.expanduser('~/.claude.json')))['env']['OWNMIND_API_KEY']\nprint(len(key))\nPY",
        "python3 - <<'PY'\nfrom google.oauth2.credentials import Credentials\ncreds = Credentials.from_authorized_user_file('token.json')\nif len(rows) > credentials_seen:\n    print(creds.valid)\nPY",
        "node --input-type=module - <<'JS'\nexport const API_KEY = process.env.OWNMIND_API_KEY;\nconsole.log(Boolean(API_KEY));\nJS",
        "cat > /tmp/check.py <<'PY'\nimport os\nAPI_KEY = os.environ['OWNMIND_API_KEY']\nPY",
        // Asking a store for what it holds.
        'security find-generic-password -s "app-credentials" -w',
        'git credential fill',
        'git config --get credential.helper',
        // Source files that happen to carry the word in their name or their text.
        'cat hooks/lib/credentials.js',
        'cp rust/apikey.rs /tmp/apikey.bak.rs',
        'cp hooks/lib/credentials.js /tmp/credentials.js.bak',
        "sed -i '' 's/api_key):/api_key, retries=3):/' tests/test_poll.py",
        "sed -i '' 's/DEFAULT_API_KEY=None/DEFAULT_API_KEY=\"\"/' app/settings.py",
        'sed -n 1,75p scripts/install-helpers/swap-api-key.cjs',
        'node --check scripts/install-helpers/swap-api-key.cjs',
        // Text that only looks like a write: a tag or a quote mark is not a redirection, `:+`
        // asks whether the key is set, and `cp` here is a variable.
        "cat > /tmp/page.html <<'EOF'\n<p>credentials are kept in the keychain</p>\n<li>.env is not read</li>\nEOF",
        "cat > /tmp/note.md <<'EOF'\n> credentials are read from the keychain\nEOF",
        'echo "key ${OWNMIND_API_KEY:+is set}" > /tmp/status.txt',
        "python3 - <<'PY'\ncp = '~/.aws/credentials'\nprint(len(open(cp).read()))\nPY",
        // The tools that store one, used where nothing is stored: a file fetched from another
        // machine, or copied or linked out under a plain name, a download kept as something else
        // or only printed, a query, an edit that is printed and not written back, and a tool asked
        // what it holds.
        'scp deploy@host.example.com:/etc/app/credentials.json /tmp/x',
        'cp ~/.aws/credentials /tmp/aws-backup',
        'ln -s ~/.aws/credentials /tmp/aws-link',
        'curl -H "X-API-Key: $OWNMIND_API_KEY" https://api.example.com/v1/items -o items.json',
        'wget -q -O - https://example.com/credentials.json | jq .',
        "yq '.api_key' config.yaml",
        'yq \'.api_key = "k2"\' config.yaml',
        'aws configure export-credentials --format env',
        'kubectl config view --minify -o jsonpath="{.users[0].name}" # credentials entry',
        // Next to a key that is only used: an export of something else, a key printed where
        // nothing keeps it, an edit in place of a file that holds none, and a search for the text
        // of a redirection.
        'export NODE_ENV=test && node scripts/check-credentials.js',
        'export PATH="$HOME/bin:$PATH" && curl -s -H "X-API-KEY: $K" https://api.example.com/v1/me',
        'echo "OWNMIND_API_KEY=abc"',
        "printf 'API_KEY=%s\\n' \"$K\"",
        "sed -i '' 's/use your credentials/sign in/' docs/notes.txt",
        'grep -rn "echo KEY > .env" scripts ; echo "no credentials written"',
      ]) {
        it(`is not an install: ${command.replace(/\n/g, '\\n')}`, () => {
          assert.notEqual(detectCommandTrigger(command), 'install',
            'nothing here stores or changes a credential');
        });
      }

      // `install` and `truncate` can replace a file as well, and are left out of the verbs the
      // rule reads. The first word of a line is all it has to go on, and a line of prose or of
      // SQL starts with these two as readily as a command does.
      for (const command of [
        "cat > /tmp/steps.md <<'EOF'\ninstall the helper, then copy your credentials\nEOF",
        "psql \"$DATABASE_URL\" <<'SQL'\ntruncate table credentials;\nSQL",
      ]) {
        it(`a line that starts with the word is not the tool of that name: ${command.replace(/\n/g, '\\n')}`, () => {
          assert.notEqual(detectCommandTrigger(command), 'install',
            'read as the file tool, every such line of text or SQL would be an install');
        });
      }
    });

    describe('a command that stores or changes a credential', () => {
      for (const command of [
        // An assignment the rest of the shell keeps.
        'export OWNMIND_API_KEY=abc',
        'export APP_HOME="$PWD/home" APP_API_KEY=abc',
        'export APP_API_KEY="$(cat ~/.app/key.txt)"',
        'setx OWNMIND_API_KEY abc',
        'set OWNMIND_API_KEY=abc',
        "$env:OWNMIND_API_KEY = 'abc'",
        'launchctl setenv OWNMIND_API_KEY abc',
        // A key assignment written into a file.
        'echo "OWNMIND_API_KEY=abc" >> .env',
        "echo 'export OWNMIND_API_KEY=abc' >> ~/.zshrc",
        'echo "OWNMIND_API_KEY=abc" | tee -a .env',
        'echo "OWNMIND_API_KEY=abc" | sudo tee -a /etc/environment',
        "printf 'OWNMIND_API_KEY=%s\\n' \"$NEW\" > .env.local",
        "echo '{\"api_key\": \"abc\"}' > ~/.app/config.json",
        "cat > .env <<'EOF'\nOWNMIND_API_KEY=abc\nEOF",
        "cat >> ~/.zshrc <<'EOF'\nexport OWNMIND_API_KEY=abc\nEOF",
        // A file that holds credentials, written, replaced or removed.
        "cat > ~/.aws/credentials <<EOF\n[default]\naws_access_key_id = x\nEOF",
        'printf "%s" "$NEW" | tee ~/.ownmind/credentials >/dev/null',
        'printf "%s" "$APP_API_KEY" > "$HOME/.app/service_key.env"',
        "printf '%s' \"$APP_API_KEY\" | ssh build-host 'umask 077; cat > ~/.config/app/api.key'",
        'cp /tmp/new-credentials.json ~/.config/app/credentials.json',
        'cp /tmp/new-credentials.json ~/.config/app/credentials.json > /dev/null 2>&1',
        'mv ~/.aws/credentials ~/.aws/credentials.bak',
        'rm ~/.ownmind/credentials',
        // …linked into place, sent to another machine, copied into a folder, or destroyed.
        'ln -sf ~/secrets/credentials.json ./credentials.json',
        'scp credentials.json deploy@host.example.com:/etc/app/credentials.json',
        'scp credentials.json deploy@host.example.com:/etc/app/',
        'cp credentials.json ~/.config/app/',
        'shred -u credentials.json',
        'unlink credentials.json',
        // …or downloaded under that name.
        'curl -fsSL https://example.com/credentials.json -o ~/.config/app/credentials.json',
        'curl -fsSL https://example.com/credentials.json --output credentials.json',
        'wget -q -O credentials.json https://example.com/credentials.json',
        'wget -q --output-document=credentials.json https://example.com/credentials.json',
        // An edit in place.
        "sed -i '' 's/^OWNMIND_API_KEY=.*/OWNMIND_API_KEY=new/' .env",
        "sed -i 's/^api_key: .*/api_key: new/' ~/.app/config.yaml",
        "perl -pi -e 's/old/new/' ~/.aws/credentials",
        'yq -i \'.api_key = "k2"\' config.yaml',
        'yq eval --inplace \'.api_key = "k2"\' config.yaml',
        // The tools whose whole job is to store one.
        'node ~/.ownmind/scripts/install-helpers/swap-api-key.cjs --rotate',
        'node scripts/install-helpers/swap-api-key.cjs --set < /tmp/new-key',
        'node "$HOME/.ownmind/scripts/install-helpers/swap-api-key.cjs" --rotate',
        'security add-generic-password -a me -s app-credentials -w "$NEW"',
        'gh secret set OWNMIND_API_KEY --body "$NEW"',
        'git config --global credential.helper osxkeychain',
        'git credential approve',
        // A login a tool keeps in a store of its own, and the keychains of Linux and Windows.
        'echo "$REGISTRY_API_KEY" | docker login registry.example.com -u ci --password-stdin',
        'podman login registry.example.com -u ci -p "$REGISTRY_API_KEY"',
        'docker logout registry.example.com; unset REGISTRY_API_KEY',
        'kubectl config set-credentials ci --token="$CI_TOKEN"',
        'gcloud container clusters get-credentials prod --region us-east1',
        'az aks get-credentials -g rg -n prod',
        'secret-tool store --label="app API key" service app account api_key',
        'secret-tool clear service app account api_key',
        'cmdkey /generic:APP_API_KEY /user:ci /pass:x',
        'cmdkey /add:host.example.com /user:ci /pass:%APP_API_KEY%',
        'cmdkey /delete:APP_API_KEY',
      ]) {
        it(`is an install: ${command.replace(/\n/g, '\\n')}`, () => {
          assert.equal(detectCommandTrigger(command), 'install');
        });
      }

      // The words were the whole rule before, so they stay a condition of the new one: nothing
      // becomes an install that was not one already.
      for (const command of [
        'echo "PORT=8080" >> .env',
        "cat > .env <<'EOF'\nPORT=8080\nEOF",
        "sed -i '' 's/^PORT=.*/PORT=9090/' .env",
        'rm .env',
        'export PATH=/opt/bin:$PATH',
        'printf "%s" "$VALUE" > ~/.app/api.key',
        'curl -fsSL https://example.com/dotenv -o .env',
        'secret-tool store --label=app service app account ci',
      ]) {
        it(`a write that names neither a key nor credentials stays what it was: ${command.replace(/\n/g, '\\n')}`, () => {
          assert.equal(detectCommandTrigger(command), null);
        });
      }

      // Stores or changes a credential, and is not seen. Each of these was an install while naming
      // a key was enough, and no part of the rule reads its shape. Recorded rather than left out,
      // because a gap nobody listed looks the same as a decision. A row moves up into the installs
      // when the rule learns its shape.
      for (const command of [
        // A file replaced, emptied or put back by a tool the rule has no verb for, or by `cp`
        // run as another user.
        'install -m 600 credentials.json ~/.config/app/credentials.json',
        'sudo -u app cp credentials.json /etc/app/credentials.json',
        'truncate -s 0 credentials.json',
        'dd if=/dev/zero of=credentials.json',
        'git checkout -- credentials.json',
        'git restore credentials.json',
        'gpg --output credentials.json --decrypt credentials.json.gpg',
        'sops -e -i credentials.json',
        'ansible-vault encrypt credentials.json',
        // A file with a plain name, rewritten by way of a temporary one.
        'jq \'.api_key = "k2"\' config.json > config.tmp && mv config.tmp config.json',
        // A login or a setting that another program keeps.
        'aws configure import --csv file://credentials.csv',
        'gcloud auth activate-service-account --key-file=credentials.json',
        'npm config set //registry.example.com/:_authToken=${NPM_API_KEY}',
        'git remote set-url origin https://ci:${GH_API_KEY}@git.example.com/o/r.git',
        'systemctl --user set-environment APP_API_KEY=x',
        'tmux setenv -g APP_API_KEY x',
        'defaults write com.example.app api_key x',
        // A row in a database.
        'psql "$DATABASE_URL" -c "UPDATE users SET api_key = \'k2\' WHERE id = 7"',
      ]) {
        it(`stores or changes one and is not seen: ${command}`, () => {
          assert.equal(detectCommandTrigger(command), null,
            'the rule reads this shape now, so the row belongs with the installs above');
        });
      }
    });

    it('leaves the existing triggers alone', () => {
      assert.equal(detectCommandTrigger('git commit -m x'), 'commit');
      assert.equal(detectCommandTrigger('git push origin main'), 'deploy');
      assert.equal(detectCommandTrigger('rm -rf /tmp/x'), 'delete');
    });
  });

  describe('detectTriggerFromContext — the same vocabulary one door further in', () => {
    // MCP report_compliance classifies free text through this. Leaving `install` out of it
    // would rebuild the mismatch this release closes, in the other entry point.
    for (const context of [
      'running install.sh on a new machine',
      '換金鑰之後要自己開設定檔確認',
      '切換帳號到測試帳號',
      '安裝完成後的驗證',
    ]) {
      it(`classifies as install: ${context}`, () => {
        assert.equal(detectTriggerFromContext(context), 'install');
      });
    }

    it('leaves the existing classifications alone', () => {
      assert.equal(detectTriggerFromContext('preparing to commit code'), 'commit');
      assert.equal(detectTriggerFromContext('準備部署到伺服器'), 'deploy');
      assert.equal(detectTriggerFromContext('準備刪除舊資料'), 'delete');
      assert.equal(detectTriggerFromContext('just reading a file'), null);
    });
  });

  describe('TRIGGER_TAG_ALIASES', () => {
    it('accepts the tags the rules actually carry', () => {
      assert.ok(TRIGGER_TAG_ALIASES.install, 'install must be a known trigger');
      for (const rule of RULES_RESPONSE.data.slice(0, 2)) {
        assert.equal(ruleMatchesTrigger(rule, 'install'), true,
          `${rule.code} is tagged for install and must be selected`);
      }
    });

    it('does not drag in rules tagged for other operations', () => {
      assert.equal(ruleMatchesTrigger(RULES_RESPONSE.data[2], 'install'), false,
        'a delete rule has nothing to say about running an install script');
    });
  });

  describe('the shell hook end to end', () => {
    let server;
    let baseUrl;
    let hits;
    let tmpHome;

    before(async () => {
      hits = [];
      server = http.createServer((req, res) => {
        hits.push(req.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(RULES_RESPONSE));
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;

      tmpHome = stageHookHome({ apiUrl: baseUrl });
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpHome, { recursive: true, force: true });
    });

    /** Run the shell hook and report whether it looked the rules up. */
    function run(command) {
      const before = hits.length;
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(repoRoot, 'hooks', 'ownmind-iron-rule-check.js')], {
          cwd: repoRoot,
          env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
          stdio: 'pipe',
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => { stdout += c; });
        child.stderr.on('data', (c) => { stderr += c; });
        child.on('error', reject);
        child.on('close', (status) => {
          // v1.26.151: either endpoint counts as "the hook looked the rules up". `/hook-context` is
        // what it asks for now; `/type/iron_rule` is the fallback for a server without it, and
        // these assertions are about whether a lookup happened at all, not about which URL.
        const reached = hits.slice(before).some((u) => (u.includes('/api/memory/hook-context') || u.includes('/api/memory/type/iron_rule')));
          resolve({ status, stdout, stderr, reached });
        });
        child.stdin.end(JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command },
        }));
      });
    }

    it('an install script reaches the rule lookup and names the rules', async () => {
      const r = await run('bash install.sh --api-key abc123');
      assert.equal(r.reached, true,
        `the install trigger never reached the API. exit=${r.status} stderr=${r.stderr.slice(0, 300)}`);
      assert.match(r.stdout, /IR-001/, 'the rule about verifying a key change must be named');
      assert.match(r.stdout, /IR-002/, 'the rule about silent script failure must be named');
      assert.doesNotMatch(r.stdout, /IR-999/, 'a delete rule must not appear during an install');
    });

    it('never blocks the command', async () => {
      const r = await run('bash install.sh --api-key abc123');
      assert.equal(r.status, 0, 'a hook must never fail the tool call it is inspecting');
      assert.doesNotMatch(r.stdout, /"decision"\s*:\s*"block"/, 'report, do not abort');
    });

    it('npm install stays silent', async () => {
      const r = await run('npm install');
      assert.equal(r.stdout.trim(), '', 'silence, not a reminder in front of every dependency install');
    });

    it('a request that only sends a key stays silent', async () => {
      const r = await run('curl -H "Authorization: Bearer $API_KEY" https://example.com/api');
      assert.equal(r.stdout.trim(), '', 'the rule about a changed key was put in front of a read');
    });

    it('writing a key into a file names the rules', async () => {
      const r = await run('echo "OWNMIND_API_KEY=abc" >> .env');
      assert.match(r.stdout, /IR-001/, 'the rule about verifying a key change must be named');
    });
  });
});
