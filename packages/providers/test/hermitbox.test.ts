import { describe, expect, it, vi } from 'vitest';
import { HermitboxError } from 'hermitbox';

// A fake Hermitbox client: no real host is called.
const made: Array<Record<string, unknown>> = [];
const deleted: string[] = [];
const ttls: number[] = [];
const runs: string[] = [];
const sandboxes = new Map<string, { state: string; labels: Record<string, string> }>();

function handle(id: string) {
  const record = sandboxes.get(id);
  if (!record) throw new HermitboxError(404, 'not_found', 'Sandbox not found');
  return {
    id,
    get state() {
      return record.state;
    },
    labels: record.labels,
    waitUntil: async () => {},
    run: async (command: string) => {
      runs.push(command);
      return { code: 0, stdout: command === 'pwd' ? '/data\n' : '', stderr: '' };
    },
    delete: async () => {
      deleted.push(id);
      sandboxes.delete(id);
      return { existed: true };
    },
    setTtl: async (seconds: number) => {
      ttls.push(seconds);
    },
    readStream: async () => {
      throw new HermitboxError(404, 'not_found', 'No such file');
    },
    // A command that runs until it is killed, then exits by SIGKILL as hermitboxd reports it.
    spawn: async () => {
      const { promise: ended, resolve: end } = Promise.withResolvers<void>();
      return {
        kill: async () => end(),
        async *stream() {
          await ended;
        },
        wait: async () => ({ code: 137, timedOut: false, killed: false }),
      };
    },
  };
}

vi.mock('hermitbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('hermitbox')>();
  return {
    ...actual,
    Hermitbox: class {
      async sandbox(options: string | Record<string, unknown>) {
        if (typeof options === 'string') return handle(options);
        made.push(options);
        const id = `sbx-${made.length}`;
        sandboxes.set(id, { state: 'running', labels: options.labels as Record<string, string> });
        return handle(id);
      }
      async sandboxes() {
        return [...sandboxes.keys()].map(handle);
      }
    },
  };
});

const { createHermitboxProvider } = await import('../src/hermitbox.ts');

const config = { url: 'http://127.0.0.1:7331', apiKey: 'hermitbox_fake', maxLifetimeSeconds: 86_400 };

describe('hermitbox provider', () => {
  it('creates a labelled sandbox with the size, a TTL past ours and the router id as idempotency key', async () => {
    const hermitbox = createHermitboxProvider({ ...config, idleSeconds: 300 });
    const created = await hermitbox.create({ size: 'medium', timeoutSeconds: 600, sandboxId: 'sbx_router' });
    expect(made.at(-1)).toMatchObject({
      resources: { memoryMb: 4096, cpuMillis: 2000 },
      labels: { sandboxrouter_id: 'sbx_router' },
      idempotencyKey: 'sbx_router',
      idle: 300,
    });
    expect(made.at(-1)!.ttl).toBeGreaterThan(600);
    expect(created).toMatchObject({ cpu: 2, memoryMib: 4096, homeDir: '/data' });
    expect(await hermitbox.listTagged()).toContainEqual({ providerSandboxId: created.providerSandboxId, sandboxId: 'sbx_router' });
  });

  it('starts from a snapshot when one is configured', async () => {
    const hermitbox = createHermitboxProvider({ ...config, snapshot: 'snap_warm' });
    await hermitbox.create({ size: 'small', timeoutSeconds: 120, sandboxId: 'sbx_fork' });
    expect(made.at(-1)).toMatchObject({ snapshot: 'snap_warm' });
    expect(made.at(-1)).not.toHaveProperty('image');
  });

  it('refuses more than one source', () => {
    expect(() => createHermitboxProvider({ ...config, image: 'alpine:3.22', snapshot: 'snap' })).toThrow(/one of/);
  });

  it('is free unless a price is configured', () => {
    const free = createHermitboxProvider(config);
    expect(free.ratePerHourMicros(free.resources('large'))).toBe(0);
    const priced = createHermitboxProvider({
      ...config,
      prices: { cpuPerHour: 10_000, memoryGibPerHour: 1_000, diskGibPerHour: 0, freeDiskGib: 0 },
    });
    expect(priced.ratePerHourMicros(priced.resources('small'))).toBe(11_000);
  });

  it('moves the deadline to past the one asked for', async () => {
    const hermitbox = createHermitboxProvider(config);
    const { providerSandboxId } = await hermitbox.create({ size: 'small', timeoutSeconds: 60, sandboxId: 'sbx_ttl' });
    await hermitbox.setTimeout({ providerSandboxId, expiresAt: new Date(Date.now() + 3_600_000) });
    expect(ttls.at(-1)).toBeGreaterThanOrEqual(3_600);
  });

  it('kills idempotently and reports a killed sandbox as gone', async () => {
    const hermitbox = createHermitboxProvider(config);
    const { providerSandboxId } = await hermitbox.create({ size: 'small', timeoutSeconds: 60, sandboxId: 'sbx_kill' });
    await hermitbox.kill(providerSandboxId);
    await hermitbox.kill(providerSandboxId);
    expect(deleted.filter((id) => id === providerSandboxId)).toHaveLength(1);
    expect(await hermitbox.isAlive(providerSandboxId)).toBe(false);
  });

  it('refuses a path outside the data directory, and maps a missing file', async () => {
    const hermitbox = createHermitboxProvider(config);
    const { providerSandboxId, expiresAt } = {
      ...(await hermitbox.create({ size: 'small', timeoutSeconds: 60, sandboxId: 'sbx_files' })),
      expiresAt: new Date(Date.now() + 60_000),
    };
    const ref = { providerSandboxId, expiresAt };
    await expect(hermitbox.readFile(ref, '/etc/passwd')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(hermitbox.readFile(ref, '/data/missing.txt')).rejects.toMatchObject({ code: 'file_not_found' });
  });

  it('reports an aborted command with no exit code', async () => {
    const hermitbox = createHermitboxProvider(config);
    const created = await hermitbox.create({ size: 'small', timeoutSeconds: 60, sandboxId: 'sbx_abort' });
    const ref = { providerSandboxId: created.providerSandboxId, expiresAt: new Date(Date.now() + 60_000) };
    const controller = new AbortController();
    const running = hermitbox.exec(ref, {
      command: 'sleep 30',
      cwd: '/data',
      env: {},
      timeoutMs: 30_000,
      onStdout: () => {},
      onStderr: () => {},
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    expect(await running).toEqual({ exitCode: null, timedOut: false });
  });

  it('maps an unknown sandbox to sandbox_not_found', async () => {
    const hermitbox = createHermitboxProvider(config);
    const ref = { providerSandboxId: 'sbx-gone', expiresAt: new Date(Date.now() + 60_000) };
    await expect(hermitbox.portUrl(ref, 3000)).rejects.toMatchObject({ code: 'sandbox_not_found' });
  });
});
