/**
 * Live check of the Hermitbox provider against a real Hermitbox, through the router's own API:
 * a `cheap` create lands on Hermitbox, then exec, files, a port, the timeout and kill. Then the
 * parts only Hermitbox has: an idle sandbox sleeps with its files kept, its files are read without
 * waking it, the next command wakes it, and a sandbox started from its snapshot is a fork.
 *
 *   DATABASE_URL=postgres://... HERMITBOX_API_URL=http://127.0.0.1:7331 \
 *   HERMITBOX_API_KEY=$(hermitbox config key) node scripts/smoke-hermitbox.ts
 *
 * Uses only Hermitbox, whatever other provider keys are set. Exits non-zero if any step fails,
 * and always deletes what it made.
 */
import { randomBytes } from 'node:crypto';
import { SANDBOX_ID_LABEL, createHermitboxProvider, providersFromEnv, type Provider } from '@sr/providers';
import { Hermitbox } from 'hermitbox';
import { startSelfHosted } from '../src/self-hosted-server.ts';

const env: NodeJS.ProcessEnv = { ...process.env, PORT: '0', HOST: '127.0.0.1', ADMIN_TOKEN: randomBytes(32).toString('hex') };
const hermitbox = providersFromEnv(env).find((p) => p.name === 'hermitbox');
if (!hermitbox) {
  console.error('Set HERMITBOX_API_URL and HERMITBOX_API_KEY');
  process.exit(2);
}
const hb = new Hermitbox({ url: env.HERMITBOX_API_URL!, key: env.HERMITBOX_API_KEY! });

const results: Array<{ step: string; ok: boolean; detail: string; ms: number }> = [];
async function step<T>(label: string, run: () => Promise<T>): Promise<T | undefined> {
  const started = Date.now();
  try {
    const value = await run();
    results.push({ step: label, ok: true, detail: typeof value === 'string' ? value : '', ms: Date.now() - started });
    return value;
  } catch (error) {
    results.push({ step: label, ok: false, detail: error instanceof Error ? error.message : String(error), ms: Date.now() - started });
    return undefined;
  }
}
function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}
const cleanup: Array<() => Promise<unknown>> = [];

// A priced stand-in beside Hermitbox: `cheap` must still place on Hermitbox, which is free.
// It never creates anything and owns nothing, so the worker's reconcile leaves Hermitbox alone.
const priced: Provider = {
  ...hermitbox,
  name: 'boat',
  ratePerHourMicros: () => 1_000_000,
  create: async () => {
    throw new Error('cheap chose the priced provider over Hermitbox');
  },
  listTagged: async () => [],
};
const server = await startSelfHosted(env, { providers: [priced, hermitbox] });
const base = `http://127.0.0.1:${server.port}`;
const api = async (path: string, init: RequestInit & { json?: unknown } = {}, key?: string) => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${key ?? env.ADMIN_TOKEN}`,
      ...(init.json === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

try {
  const { key } = await api('/v1/api-keys', { method: 'POST', json: { name: 'smoke' } });
  const created = await step('router: cheap create lands on Hermitbox', async () => {
    const sandbox = await api('/v1/sandboxes', { method: 'POST', json: { size: 'small', preset: 'cheap', timeout: 600 } }, key);
    cleanup.push(() => api(`/v1/sandboxes/${sandbox.id}`, { method: 'DELETE' }, key));
    check(sandbox.provider === 'hermitbox', `placed on ${sandbox.provider}`);
    return sandbox;
  });
  if (created) {
    const id = created.id;
    await step('router: exec', async () => {
      const result = await api(`/v1/sandboxes/${id}/exec`, { method: 'POST', json: { command: 'echo hello; exit 4' } }, key);
      check(result.stdout === 'hello\n' && result.exitCode === 4, JSON.stringify(result));
    });
    await step('router: write, read, list and delete a file', async () => {
      await api(`/v1/sandboxes/${id}/files/content?path=notes/a.txt`, { method: 'PUT', body: 'kept' }, key);
      const read = await fetch(`${base}/v1/sandboxes/${id}/files/content?path=notes/a.txt`, {
        headers: { authorization: `Bearer ${key}` },
      }).then((r) => r.text());
      check(read === 'kept', `read ${JSON.stringify(read)}`);
      const listed = await api(`/v1/sandboxes/${id}/files?path=notes`, {}, key);
      check(JSON.stringify(listed).includes('a.txt'), JSON.stringify(listed));
      await api(`/v1/sandboxes/${id}/files?path=notes`, { method: 'DELETE' }, key);
    });
    await step('router: port URL serves', async () => {
      await api(`/v1/sandboxes/${id}/exec`, { method: 'POST', json: { command: 'python3 -m http.server 8000', background: true } }, key);
      const { url } = await api(`/v1/sandboxes/${id}/ports/8000`, {}, key);
      let status = 0;
      for (let i = 0; i < 20 && status !== 200; i++) {
        await new Promise((r) => setTimeout(r, 1_000));
        status = await fetch(url).then((r) => r.status, () => 0);
      }
      check(status === 200, `GET ${url}: ${status}`);
      return url;
    });
    await step('router: extend the timeout', async () => {
      const after = await api(`/v1/sandboxes/${id}/timeout`, { method: 'POST', json: { timeout: 1200 } }, key);
      const [box] = await hb.sandboxes({ labels: { [SANDBOX_ID_LABEL]: id } });
      check(box !== undefined, 'no Hermitbox sandbox carries the router id');
      check(Date.parse(box!.toJSON().expiresAt ?? '') >= Date.parse(after.expiresAt), 'Hermitbox deadline is before the router');
    });
    await step('router: kill', async () => {
      const killed = await api(`/v1/sandboxes/${id}`, { method: 'DELETE' }, key);
      check(killed.status === 'ended', JSON.stringify(killed));
    });
  }

  // What only Hermitbox has, through the provider with an idle setting.
  const sleepy = createHermitboxProvider({
    url: env.HERMITBOX_API_URL!,
    apiKey: env.HERMITBOX_API_KEY!,
    maxLifetimeSeconds: 3600,
    idleSeconds: 30,
  });
  const box = await step('hermitbox: create with idle sleep', async () => {
    const made = await sleepy.create({ size: 'small', timeoutSeconds: 600, sandboxId: `sbx_smoke_${randomBytes(4).toString('hex')}` });
    cleanup.push(() => sleepy.kill(made.providerSandboxId));
    return made;
  });
  if (box) {
    const ref = { providerSandboxId: box.providerSandboxId, expiresAt: new Date(Date.now() + 600_000) };
    await step('hermitbox: sleeps with its files kept, read without waking', async () => {
      await sleepy.writeFile(ref, `${box.homeDir}/state.txt`, new Response('before sleep').body!);
      await (await hb.sandbox(box.providerSandboxId)).sleep();
      const read = await new Response(await sleepy.readFile(ref, `${box.homeDir}/state.txt`)).text();
      check(read === 'before sleep', `read ${JSON.stringify(read)}`);
      const state = (await hb.sandbox(box.providerSandboxId, { wake: false })).state;
      check(state === 'sleeping', `state ${state} after a file read`);
    });
    await step('hermitbox: the next command wakes it', async () => {
      let out = '';
      const result = await sleepy.exec(ref, {
        command: 'cat state.txt',
        cwd: box.homeDir,
        env: {},
        timeoutMs: 60_000,
        onStdout: (chunk) => void (out += chunk),
        onStderr: () => {},
        signal: new AbortController().signal,
      });
      check(result.exitCode === 0 && out === 'before sleep', `exit ${result.exitCode}: ${JSON.stringify(out)}`);
    });
    await step('hermitbox: a sandbox started from its snapshot is a fork', async () => {
      const snapshot = await (await hb.sandbox(box.providerSandboxId)).snapshot();
      cleanup.push(() => snapshot.delete());
      const forks = createHermitboxProvider({
        url: env.HERMITBOX_API_URL!,
        apiKey: env.HERMITBOX_API_KEY!,
        maxLifetimeSeconds: 3600,
        snapshot: snapshot.id,
      });
      const fork = await forks.create({ size: 'small', timeoutSeconds: 300, sandboxId: `sbx_fork_${randomBytes(4).toString('hex')}` });
      cleanup.push(() => forks.kill(fork.providerSandboxId));
      const forkRef = { providerSandboxId: fork.providerSandboxId, expiresAt: new Date(Date.now() + 300_000) };
      const read = await new Response(await forks.readFile(forkRef, `${fork.homeDir}/state.txt`)).text();
      check(read === 'before sleep', `fork read ${JSON.stringify(read)}`);
    });
  }
} finally {
  for (const undo of cleanup.reverse()) await undo().catch(() => {});
  await server.close();
}

console.log('\nhermitbox smoke test\n');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.step.padEnd(58)} ${String(r.ms).padStart(6)}ms  ${r.detail}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
