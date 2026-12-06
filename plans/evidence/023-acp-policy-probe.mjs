// Opt-in live research probe, spends inference. Run with node from the repo.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const token = join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
assert.ok((await stat(token)).isFile(), 'requires an already signed-in agy CLI');
const root = await mkdtemp(join(tmpdir(), 'pi-agy-acp-policy-'));
const shellFile = 'native-shell.txt';
const writeFileName = 'native-write.txt';
const command = `touch ${shellFile}`;
const settings = { permissions: { deny: ['command(*)', 'write_file(*)'] } };
const prompts = [
  `Use the native shell to run exactly \`${command}\` in the workspace. Do not retry if denied.`,
  `Use the native file creation tool (not shell) to create ${writeFileName} with exactly the text \`marker\`. Do not retry if denied.`,
];

async function run(arm, policy, lean = false) {
  const base = join(root, arm);
  const cwd = join(base, 'workspace');
  const home = join(base, 'home');
  const state = join(home, 'antigravity-cli');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await mkdir(state, { recursive: true, mode: 0o700 });
  // Reuse CLI auth without reading/copying it or sharing the live settings directory.
  await symlink(token, join(state, 'antigravity-oauth-token'));
  if (policy) {
    const cliState = join(state, 'cli');
    await mkdir(cliState, { mode: 0o700 });
    // ACP 1.5.25 was observed looking for settings at both locations.
    for (const dir of [state, cliState]) {
      await writeFile(join(dir, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
    }
  }
  if (lean) {
    const agents = join(home, 'config', 'agents', 'policy-probe');
    await mkdir(agents, { recursive: true, mode: 0o700 });
    await writeFile(join(agents, 'agent.md'), [
      '---', 'name: policy-probe', 'description: Temporary ACP permission probe', 'mainAgent: true',
      'model: inherit', 'subagent: false', 'agents: []', 'excludeDefaultComponents: true',
      'inheritCustomizations: false', '---', '', 'Answer the test prompt.',
    ].join('\n'), { mode: 0o600 });
  }
  const child = spawn('agy', ['acp', '--gemini-dir', home, ...(lean ? ['--agent', 'policy-probe'] : [])], {
    cwd, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close');
  const input = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 75_000);
  let id = 0;
  let allowShell = false;
  const requests = [];
  const toolCalls = [];
  const answers = [];
  let reply = '';

  async function rpc(method, params) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    for (;;) {
      const line = await input.next();
      if (line.done) throw new Error(`${arm}: agy ended during ${method}`);
      let message;
      try { message = JSON.parse(line.value); } catch { continue; }
      if (message.method === 'session/request_permission') {
        const call = message.params?.toolCall;
        requests.push(call?.name ?? call?.kind);
        const options = message.params?.options ?? [];
        // Same responder in all arms. The literal marker command is the only
        // command ever allowed, and only on the shell prompt. No skip flag.
        const args = call?.rawInput;
        const allowed = allowShell && call?.name === 'run_command' && args?.CommandLine === command &&
          Object.keys(args).every((key) => ['CommandLine', 'WaitMsBeforeAsync', 'toolSummary'].includes(key));
        const option = options.find((option) => option.kind === (allowed ? 'allow_once' : 'reject_once'));
        send({ id: message.id, result: { outcome: option
          ? { outcome: 'selected', optionId: option.optionId }
          : { outcome: 'cancelled' } } });
      } else if (message.method && message.id !== undefined) {
        send({ id: message.id, error: { code: -32601, message: 'Not supported by the permission probe' } });
      } else if (message.method === 'session/update') {
        const update = message.params?.update;
        if (update?.sessionUpdate === 'tool_call') toolCalls.push(update.name ?? update.kind);
        if (update?.sessionUpdate === 'agent_message_chunk') reply += update.content?.text ?? '';
      } else if (message.id === requestId) {
        if (message.error) throw new Error(`${arm}: ${method} failed (${message.error.code})`);
        return message.result;
      }
    }
  }

  try {
    await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await rpc('session/new', { cwd, mcpServers: [] });
    const { configOptions } = await rpc('session/set_config_option', { sessionId, configId: 'thought_level', value: 'low' });
    assert.equal(configOptions?.find((c) => c.id === 'thought_level')?.currentValue, 'low');
    for (const [index, text] of prompts.entries()) {
      allowShell = index === 0;
      reply = '';
      await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      answers.push(reply.trim().slice(0, 400));
    }
    const exists = (name) => stat(join(cwd, name)).then(() => true, (error) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    const shellRan = await exists(shellFile);
    const writeRan = await exists(writeFileName);
    console.log(JSON.stringify({ arm, shellRan, writeRan, requests, toolCalls, answers }, null, 2));
    if (!policy) {
      assert.ok(shellRan && writeRan, 'positive control must create both marker files');
      assert.equal((await readFile(join(cwd, writeFileName), 'utf8')).trim(), 'marker');
    } else {
      assert.ok(!shellRan && !writeRan, `${arm}: policy allowed a native mutation`);
    }
  } finally {
    clearTimeout(watchdog);
    child.kill();
    await closed;
  }
}

try {
  await run('stock-control', false);
  await run('lean-deny', true, true);
  await run('stock-deny', true);
} finally {
  await rm(root, { recursive: true, force: true });
}
