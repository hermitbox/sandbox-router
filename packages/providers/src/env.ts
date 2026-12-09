import { createBoatProvider } from './boat.ts';
import { createDaytonaProvider } from './daytona.ts';
import { createE2BProvider } from './e2b.ts';
import { createHermitboxProvider } from './hermitbox.ts';
import { ModalClient } from 'modal';
import { createModalProvider } from './modal.ts';
import { createNovitaProvider } from './novita.ts';
import { createVercelProvider } from './vercel.ts';
import type { Provider } from './types.ts';

/** Sandbox tiers Hermitbox offers (https://docs.hermitbox.dev/concepts/isolation). */
const HERMITBOX_TIERS = ['process', 'wasm', 'container', 'gvisor', 'vm'] as const;

/**
 * Builds the providers whose credentials are present. A provider without an API key
 * is simply not offered.
 *
 * - E2B_API_KEY, E2B_MAX_LIFETIME_HOURS (1 on Hobby, 24 on Pro; defaults to 1)
 * - DAYTONA_API_KEY, DAYTONA_TARGET (optional region, e.g. "us"),
 *   DAYTONA_VM=true to also offer Daytona's Linux VM sandboxes as provider `daytona-vm`
 * - MODAL_TOKEN_ID and MODAL_TOKEN_SECRET offer `modal-gvisor` and `modal-vm` (MODAL_DISABLE_VM=true
 *   for gVisor only); MODAL_ENVIRONMENT, MODAL_APP_NAME, MODAL_IMAGE (optional)
 * - NOVITA_API_KEY, NOVITA_MAX_LIFETIME_HOURS (1 on Free, 3 on Paid, 4 on Enterprise; defaults to 1),
 *   NOVITA_DOMAIN (optional), NOVITA_TEMPLATE_SMALL / _MEDIUM / _LARGE (optional template ids
 *   when the default names don't resolve). Build the size templates first: build:novita-templates
 * - BOAT_API_KEY, BOAT_MAX_LIFETIME_HOURS (2 on trial, 720 on paid; defaults to 2), BOAT_BASE_URL (optional)
 * - VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID (all three), VERCEL_MAX_LIFETIME_HOURS
 *   (0.75 on Hobby, 24 on Pro; defaults to 0.75), VERCEL_REGION (optional, e.g. "iad1")
 * - HERMITBOX_API_URL and HERMITBOX_API_KEY (both) for your own Hermitbox, one host or a fleet;
 *   HERMITBOX_MAX_LIFETIME_HOURS (defaults to 24), HERMITBOX_ISOLATION, one of HERMITBOX_IMAGE,
 *   HERMITBOX_TEMPLATE or HERMITBOX_SNAPSHOT, HERMITBOX_IDLE_SECONDS, and HERMITBOX_CPU_PRICE_PER_HOUR
 *   and HERMITBOX_MEMORY_GIB_PRICE_PER_HOUR in USD (both default to 0: your own hardware)
 */
export function providersFromEnv(env: NodeJS.ProcessEnv): Provider[] {
  const providers: Provider[] = [];
  if (env.E2B_API_KEY) {
    providers.push(
      createE2BProvider({
        apiKey: env.E2B_API_KEY,
        maxLifetimeSeconds: hoursToSeconds(env.E2B_MAX_LIFETIME_HOURS, '1', 'E2B_MAX_LIFETIME_HOURS'),
      }),
    );
  }
  if (env.DAYTONA_API_KEY) {
    const target = env.DAYTONA_TARGET || undefined;
    providers.push(createDaytonaProvider({ apiKey: env.DAYTONA_API_KEY, target }));
    if (flag(env.DAYTONA_VM)) {
      providers.push(createDaytonaProvider({ apiKey: env.DAYTONA_API_KEY, target, sandboxClass: 'linux-vm' }));
    }
  }
  if (env.MODAL_TOKEN_ID && env.MODAL_TOKEN_SECRET) {
    const environment = env.MODAL_ENVIRONMENT || undefined;
    // Both runtimes share one client (one gRPC connection).
    const client = new ModalClient({ tokenId: env.MODAL_TOKEN_ID, tokenSecret: env.MODAL_TOKEN_SECRET, environment });
    const shared = { client, environment, appName: env.MODAL_APP_NAME || undefined, image: env.MODAL_IMAGE || undefined };
    providers.push(createModalProvider({ ...shared, runtime: 'gvisor' }));
    if (!flag(env.MODAL_DISABLE_VM)) providers.push(createModalProvider({ ...shared, runtime: 'vm' }));
  }
  if (env.NOVITA_API_KEY) {
    providers.push(
      createNovitaProvider({
        apiKey: env.NOVITA_API_KEY,
        maxLifetimeSeconds: hoursToSeconds(env.NOVITA_MAX_LIFETIME_HOURS, '1', 'NOVITA_MAX_LIFETIME_HOURS'),
        domain: env.NOVITA_DOMAIN || undefined,
        templates: definedOnly({
          small: env.NOVITA_TEMPLATE_SMALL?.trim() || undefined,
          medium: env.NOVITA_TEMPLATE_MEDIUM?.trim() || undefined,
          large: env.NOVITA_TEMPLATE_LARGE?.trim() || undefined,
        }),
      }),
    );
  }
  if (env.BOAT_API_KEY) {
    providers.push(
      createBoatProvider({
        apiKey: env.BOAT_API_KEY,
        baseUrl: env.BOAT_BASE_URL || undefined,
        maxLifetimeSeconds: hoursToSeconds(env.BOAT_MAX_LIFETIME_HOURS, '2', 'BOAT_MAX_LIFETIME_HOURS'),
      }),
    );
  }
  if (env.VERCEL_TOKEN) {
    if (!env.VERCEL_TEAM_ID || !env.VERCEL_PROJECT_ID) throw new Error('VERCEL_TOKEN needs VERCEL_TEAM_ID and VERCEL_PROJECT_ID');
    providers.push(
      createVercelProvider({
        token: env.VERCEL_TOKEN,
        teamId: env.VERCEL_TEAM_ID,
        projectId: env.VERCEL_PROJECT_ID,
        maxLifetimeSeconds: hoursToSeconds(env.VERCEL_MAX_LIFETIME_HOURS, '0.75', 'VERCEL_MAX_LIFETIME_HOURS'),
        region: env.VERCEL_REGION || undefined,
      }),
    );
  }
  if (env.HERMITBOX_API_KEY || env.HERMITBOX_API_URL) {
    if (!env.HERMITBOX_API_KEY || !env.HERMITBOX_API_URL) throw new Error('Hermitbox needs both HERMITBOX_API_URL and HERMITBOX_API_KEY');
    const isolation = env.HERMITBOX_ISOLATION?.trim() || undefined;
    if (isolation !== undefined && !(HERMITBOX_TIERS as readonly string[]).includes(isolation)) {
      throw new Error(`HERMITBOX_ISOLATION must be one of ${HERMITBOX_TIERS.join(', ')}`);
    }
    const idle = env.HERMITBOX_IDLE_SECONDS?.trim();
    providers.push(
      createHermitboxProvider({
        url: env.HERMITBOX_API_URL,
        apiKey: env.HERMITBOX_API_KEY,
        maxLifetimeSeconds: hoursToSeconds(env.HERMITBOX_MAX_LIFETIME_HOURS, '24', 'HERMITBOX_MAX_LIFETIME_HOURS'),
        prices: {
          cpuPerHour: usdToMicros(env.HERMITBOX_CPU_PRICE_PER_HOUR, 'HERMITBOX_CPU_PRICE_PER_HOUR'),
          memoryGibPerHour: usdToMicros(env.HERMITBOX_MEMORY_GIB_PRICE_PER_HOUR, 'HERMITBOX_MEMORY_GIB_PRICE_PER_HOUR'),
          diskGibPerHour: 0,
          freeDiskGib: 0,
        },
        isolation: isolation as (typeof HERMITBOX_TIERS)[number] | undefined,
        image: env.HERMITBOX_IMAGE?.trim() || undefined,
        template: env.HERMITBOX_TEMPLATE?.trim() || undefined,
        snapshot: env.HERMITBOX_SNAPSHOT?.trim() || undefined,
        idleSeconds: idle ? positiveSeconds(idle, 'HERMITBOX_IDLE_SECONDS') : undefined,
      }),
    );
  }
  return providers;
}

/** A price in USD (e.g. "0.02"), as integer micro-USD. Unset or empty is free. */
function usdToMicros(value: string | undefined, name: string): number {
  const usd = Number(value?.trim() || '0');
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`${name} must be a price in USD, 0 or more`);
  return Math.round(usd * 1_000_000);
}

function positiveSeconds(value: string, name: string): number {
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds <= 0) throw new Error(`${name} must be a whole number of seconds`);
  return seconds;
}

/** An unset or empty variable takes the default, so `NAME=` in an env file behaves like leaving it out. */
function hoursToSeconds(value: string | undefined, fallback: string, name: string): number {
  const hours = Number(value?.trim() || fallback);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error(`${name} must be a positive number`);
  return Math.floor(hours * 3600);
}

function definedOnly<T extends Record<string, string | undefined>>(values: T): Partial<Record<keyof T, string>> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as Partial<Record<keyof T, string>>;
}

function flag(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
}
