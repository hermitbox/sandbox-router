import { posix } from 'node:path';
import { Hermitbox, HermitboxError, type Sandbox, type SandboxOptions } from 'hermitbox';
import { ProviderError, type ProviderErrorCode, errorMessage } from './errors.ts';
import { type PriceSheet, ratePerHour } from './pricing.ts';
import { shellQuote } from './shell.ts';
import {
  SANDBOX_ID_LABEL,
  SIZE_SPECS,
  type CreatedSandbox,
  type ExecResult,
  type FileEntry,
  type Provider,
  type Resources,
  type SandboxRef,
  type TaggedSandbox,
} from './types.ts';

/**
 * Hermitbox runs sandboxes on machines you own (https://hermitbox.dev), one host or a fleet,
 * reached through its public API with the `hermitbox` SDK. It has no list price: the price
 * sheet is zero unless one is configured, so `cheap` places sandboxes here first and the cloud
 * providers take the overflow.
 *
 * A sandbox's files live in its data directory, which Hermitbox keeps through sleep, snapshots
 * and forks; file paths are relative to it, so this provider serves only paths inside it.
 */

/**
 * Hermitbox deletes a sandbox when its TTL ends. This margin keeps that deadline after ours,
 * so the router's own kill at its deadline is the one that ends it.
 */
const DEADLINE_MARGIN_SECONDS = 60;
/** States in which a sandbox exists and can run, or wakes to run, commands. */
const LIVE_STATES = new Set<string>(['creating', 'starting', 'running', 'sleeping', 'resting', 'restoring']);

export interface HermitboxConfig {
  /** The API's address, e.g. http://127.0.0.1:7331 or https://sandboxes.example.com. */
  url: string;
  /** A project API key (`hermitbox_...`). */
  apiKey: string;
  /** Longest a sandbox may live. Hermitbox has no limit of its own; a project's maxTtl still applies. */
  maxLifetimeSeconds: number;
  /** What a sandbox costs here, if you count your hardware. Zero by default. */
  prices?: PriceSheet;
  /** Requires this tier (`process`, `wasm`, `container`, `gvisor`, `vm`); Hermitbox refuses a create it can't give. */
  isolation?: SandboxOptions['isolation'];
  /** Image for the container, gvisor and vm tiers. */
  image?: string;
  /** Starts every sandbox from this template. */
  template?: string;
  /** Starts every sandbox as a fork of this snapshot, with its files and installed tools. */
  snapshot?: string;
  /** Puts a sandbox to sleep after this long without activity; the next command, file or port request wakes it, state kept. */
  idleSeconds?: number;
  /** For tests: the fetch the SDK uses. */
  fetch?: typeof fetch;
}

/** What a 404 means depends on the call: the sandbox for lifecycle calls, a path for file calls. */
type NotFoundMeans = 'sandbox' | 'file';

export function createHermitboxProvider(config: HermitboxConfig): Provider {
  const sources = [config.image, config.template, config.snapshot].filter((value) => value !== undefined);
  if (sources.length > 1) throw new Error('Hermitbox takes one of an image, a template or a snapshot');
  const hb = new Hermitbox({ url: config.url, key: config.apiKey, fetch: config.fetch });
  const prices: PriceSheet = config.prices ?? { cpuPerHour: 0, memoryGibPerHour: 0, diskGibPerHour: 0, freeDiskGib: 0 };
  /** The data directory of each sandbox, learned at create or on first use. */
  const dataDirs = new Map<string, string>();

  const fail = (error: unknown, context: string, notFound: NotFoundMeans = 'sandbox'): never => {
    throw toProviderError(error, context, notFound);
  };

  /** A handle on the sandbox. Looking it up wakes a sleeping one unless `wake` is false. */
  const open = async (providerSandboxId: string, wake = true): Promise<Sandbox> => {
    try {
      return await hb.sandbox(providerSandboxId, { wake });
    } catch (error) {
      return fail(error, 'get sandbox');
    }
  };

  /** Where commands start by default: the data directory, which files are relative to. */
  const dataDirOf = async (box: Sandbox): Promise<string> => {
    const known = dataDirs.get(box.id);
    if (known) return known;
    const result = await box.run('pwd', { cwd: undefined });
    const dir = result.stdout.trim();
    if (result.code !== 0 || !dir.startsWith('/')) {
      throw new ProviderError('hermitbox', 'unknown', `hermitbox could not find the data directory: ${result.stderr.trim()}`);
    }
    dataDirs.set(box.id, dir);
    return dir;
  };

  /** A path relative to the data directory, or a refusal for one outside it. */
  const relative = (dir: string, path: string): string => {
    const inside = posix.relative(dir, posix.normalize(path));
    if (inside === '') return '.';
    if (inside.startsWith('..') || posix.isAbsolute(inside)) {
      throw new ProviderError(
        'hermitbox',
        'invalid_request',
        `Hermitbox serves files in the sandbox's data directory (${dir}); ${path} is outside it`,
      );
    }
    return inside;
  };

  /** Opens the sandbox for a file call and resolves the path in its data directory. */
  const filePath = async (ref: SandboxRef, path: string, wake: boolean) => {
    const box = await open(ref.providerSandboxId, wake);
    const dir = dataDirs.get(box.id) ?? (await dataDirOf(wake ? box : await open(ref.providerSandboxId)));
    return { box, path: relative(dir, path) };
  };

  /** A 404 from a file call doesn't say which is missing: a missing sandbox wins over a missing file. */
  const failFile = async (providerSandboxId: string, error: unknown, context: string): Promise<never> => {
    const mapped = toProviderError(error, context, 'file');
    if (mapped.code === 'file_not_found' && !(await alive(providerSandboxId).catch(() => true))) {
      throw new ProviderError('hermitbox', 'sandbox_not_found', `hermitbox ${context} failed: sandbox not found`, { cause: error });
    }
    throw mapped;
  };

  const alive = async (providerSandboxId: string): Promise<boolean> => {
    try {
      const box = await hb.sandbox(providerSandboxId, { wake: false });
      return LIVE_STATES.has(box.state);
    } catch (error) {
      const mapped = toProviderError(error, 'get sandbox', 'sandbox');
      if (mapped.code === 'sandbox_not_found') return false;
      throw mapped;
    }
  };

  const ttlUntil = (expiresAt: Date) =>
    Math.min(Math.ceil((expiresAt.getTime() - Date.now()) / 1000) + DEADLINE_MARGIN_SECONDS, config.maxLifetimeSeconds);

  return {
    name: 'hermitbox',
    maxLifetimeSeconds: config.maxLifetimeSeconds,
    // A TTL change sets the deadline to now + ttl, so it moves either way.
    canExtendTimeout: true,

    // Hermitbox enforces the limits it is asked for, or refuses the create.
    resources: (size) => ({ ...SIZE_SPECS[size], diskMib: null }),

    ratePerHourMicros: (resources: Resources) => ratePerHour(prices, resources),

    async create({ size, timeoutSeconds, sandboxId }): Promise<CreatedSandbox> {
      const spec = SIZE_SPECS[size];
      const started = new Date();
      let box: Sandbox;
      try {
        box = await hb.sandbox({
          ...(config.image ? { image: config.image } : {}),
          ...(config.template ? { template: config.template } : {}),
          ...(config.snapshot ? { snapshot: config.snapshot } : {}),
          ...(config.isolation ? { isolation: config.isolation } : {}),
          ...(config.idleSeconds ? { idle: config.idleSeconds } : {}),
          resources: { memoryMb: spec.memoryMib, cpuMillis: spec.cpu * 1000 },
          ttl: Math.min(timeoutSeconds + DEADLINE_MARGIN_SECONDS, config.maxLifetimeSeconds),
          labels: { [SANDBOX_ID_LABEL]: sandboxId },
          // A retried create returns the same sandbox instead of a second one.
          idempotencyKey: sandboxId,
        });
      } catch (error) {
        return fail(error, 'create');
      }
      try {
        if (box.state !== 'running') await box.waitUntil('running');
        return {
          providerSandboxId: box.id,
          cpu: spec.cpu,
          memoryMib: spec.memoryMib,
          diskMib: null,
          homeDir: await dataDirOf(box),
          startedAt: started,
        };
      } catch (error) {
        // Don't leave a sandbox running that we can't use.
        await box.delete().catch(() => {});
        return fail(error, 'create');
      }
    },

    async kill(providerSandboxId) {
      dataDirs.delete(providerSandboxId);
      try {
        // Deleting a sleeping sandbox needs no wake.
        const box = await hb.sandbox(providerSandboxId, { wake: false });
        await box.delete();
      } catch (error) {
        const mapped = toProviderError(error, 'kill', 'sandbox');
        if (mapped.code === 'sandbox_not_found') return;
        throw mapped;
      }
    },

    async setTimeout(ref) {
      const box = await open(ref.providerSandboxId, false);
      try {
        await box.setTtl(Math.max(1, ttlUntil(ref.expiresAt)));
      } catch (error) {
        fail(error, 'set timeout');
      }
    },

    async listTagged(): Promise<TaggedSandbox[]> {
      try {
        const result: TaggedSandbox[] = [];
        for (const box of await hb.sandboxes()) {
          const sandboxId = box.labels[SANDBOX_ID_LABEL];
          if (sandboxId && LIVE_STATES.has(box.state)) result.push({ providerSandboxId: box.id, sandboxId });
        }
        return result;
      } catch (error) {
        return fail(error, 'list');
      }
    },

    isAlive: (providerSandboxId) => alive(providerSandboxId),

    async exec(ref, request): Promise<ExecResult> {
      if (request.signal.aborted) return { exitCode: null, timedOut: false };
      const box = await open(ref.providerSandboxId);
      const timeout = Math.max(1, Math.ceil(request.timeoutMs / 1000));
      let process;
      try {
        process = await box.spawn(request.command, { cwd: request.cwd, env: request.env, timeout });
      } catch (error) {
        return fail(error, 'exec');
      }
      // Killing the process ends its output with an exit, which the loop below reads.
      const onAbort = () => void process.kill().catch(() => {});
      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) onAbort();
      try {
        for await (const chunk of process.stream()) {
          if (chunk.stream === 'stdout') await request.onStdout(chunk.data);
          else await request.onStderr(chunk.data);
        }
        const result = await process.wait();
        if (result.timedOut) return { exitCode: null, timedOut: true };
        // Hermitbox reports a process the caller killed by its signal's exit code; aborted is null.
        if (request.signal.aborted) return { exitCode: null, timedOut: false };
        return { exitCode: result.killed ? null : result.code, timedOut: false };
      } catch (error) {
        if (request.signal.aborted) return { exitCode: null, timedOut: false };
        // An output callback or the stream failed: don't leave the command running.
        void process.kill().catch(() => {});
        return fail(error, 'exec');
      } finally {
        request.signal.removeEventListener('abort', onAbort);
      }
    },

    async startBackground(ref, request) {
      const box = await open(ref.providerSandboxId);
      try {
        // Without a timeout the process runs until it exits or the sandbox ends.
        await box.spawn(request.command, { cwd: request.cwd, env: request.env });
      } catch (error) {
        fail(error, 'start background command');
      }
    },

    async readFile(ref, path) {
      // A sleeping sandbox's files are served by its host without waking it.
      const { box, path: inside } = await filePath(ref, path, false);
      try {
        return await box.readStream(inside);
      } catch (error) {
        return failFile(ref.providerSandboxId, error, `read ${path}`);
      }
    },

    async writeFile(ref, path, data) {
      const { box, path: inside } = await filePath(ref, path, false);
      try {
        // Creates missing parent directories and replaces an existing file.
        await box.write(inside, data);
      } catch (error) {
        await failFile(ref.providerSandboxId, error, `write ${path}`);
      }
    },

    async listFiles(ref, path): Promise<FileEntry[]> {
      const { box, path: inside } = await filePath(ref, path, false);
      try {
        const files = await box.files.list(inside);
        return files.map((entry) => ({
          name: entry.name,
          path: posix.join(path, entry.name),
          type: entry.kind === 'directory' ? 'dir' : entry.kind === 'symlink' ? 'symlink' : 'file',
          size: entry.size,
          modifiedAt: new Date(entry.modified * 1000).toISOString(),
        }));
      } catch (error) {
        return failFile(ref.providerSandboxId, error, `list ${path}`);
      }
    },

    async removeFile(ref, path) {
      const { box, path: inside } = await filePath(ref, path, true);
      try {
        // The files API removes a file or an empty directory; a directory with files goes with rm -r.
        const info = await box.files.stat(inside);
        if (info.kind !== 'directory') {
          await box.files.delete(inside);
          return;
        }
        const result = await box.run(`rm -rf -- ${shellQuote(path)}`, { cwd: undefined });
        if (result.code !== 0) {
          throw new ProviderError('hermitbox', 'invalid_request', `hermitbox remove ${path}: ${result.stderr.trim()}`);
        }
      } catch (error) {
        await failFile(ref.providerSandboxId, error, `remove ${path}`);
      }
    },

    async portUrl(ref, port) {
      const box = await open(ref.providerSandboxId);
      try {
        // The URL stays the same while the sandbox lives, through sleep and wake.
        return { url: await box.expose(port), expiresAt: null };
      } catch (error) {
        return fail(error, `expose port ${port}`);
      }
    },
  };
}

function toProviderError(error: unknown, context: string, notFound: NotFoundMeans): ProviderError {
  if (error instanceof ProviderError) return error;
  if (!(error instanceof HermitboxError)) {
    // fetch rejects with a TypeError when the API can't be reached.
    const code: ProviderErrorCode = error instanceof TypeError ? 'unavailable' : 'unknown';
    return new ProviderError('hermitbox', code, `hermitbox ${context} failed: ${errorMessage(error)}`, { cause: error });
  }
  const message = `hermitbox ${context} failed: ${error.status} ${error.code}: ${error.message}`;
  const code = ((): ProviderErrorCode => {
    if (error.status === 404) return notFound === 'sandbox' ? 'sandbox_not_found' : 'file_not_found';
    if (error.status === 429) return 'rate_limited';
    // No answer (0), bad credentials, a node that is down or a host without room for it.
    if (error.status === 0 || error.status === 401 || error.status === 403 || error.status >= 500) return 'unavailable';
    if (error.status >= 400) return 'invalid_request';
    return 'unknown';
  })();
  return new ProviderError('hermitbox', code, message, { cause: error });
}
