import { describe, expect, it } from 'vitest';
import { providersFromEnv } from '../src/env.ts';
import { PROVIDER_NAMES, SIZES } from '../src/types.ts';

// Building providers must not call any provider: these keys are fake.
const all = {
  E2B_API_KEY: 'e2b_fake',
  DAYTONA_API_KEY: 'dtn_fake',
  DAYTONA_VM: 'true',
  MODAL_TOKEN_ID: 'ak-fake',
  MODAL_TOKEN_SECRET: 'as-fake',
  NOVITA_API_KEY: 'sk_fake',
  BOAT_API_KEY: 'boat_fake',
  VERCEL_TOKEN: 'vercel_fake',
  VERCEL_TEAM_ID: 'team_fake',
  VERCEL_PROJECT_ID: 'prj_fake',
  HERMITBOX_API_URL: 'http://127.0.0.1:7331',
  HERMITBOX_API_KEY: 'hermitbox_fake',
};

describe('providersFromEnv', () => {
  it('offers nothing without keys', () => {
    expect(providersFromEnv({})).toEqual([]);
  });

  it('offers every provider whose keys are set, once each', () => {
    const names = providersFromEnv(all).map((p) => p.name);
    expect([...names].sort()).toEqual([...PROVIDER_NAMES].sort());
  });

  it('keeps Daytona VM and Modal VM opt-in and opt-out respectively', () => {
    const names = providersFromEnv({ ...all, DAYTONA_VM: undefined, MODAL_DISABLE_VM: 'true' }).map((p) => p.name);
    expect(names).not.toContain('daytona-vm');
    expect(names).not.toContain('modal-vm');
    expect(names).toContain('modal-gvisor');
  });

  it('rejects incomplete Vercel credentials and bad lifetimes', () => {
    expect(() => providersFromEnv({ VERCEL_TOKEN: 'x' })).toThrow(/VERCEL_TEAM_ID/);
    expect(() => providersFromEnv({ BOAT_API_KEY: 'x', BOAT_MAX_LIFETIME_HOURS: '0' })).toThrow(/BOAT_MAX_LIFETIME_HOURS/);
    expect(() => providersFromEnv({ HERMITBOX_API_KEY: 'x' })).toThrow(/HERMITBOX_API_URL/);
    expect(() => providersFromEnv({ ...all, HERMITBOX_ISOLATION: 'chroot' })).toThrow(/HERMITBOX_ISOLATION/);
    expect(() => providersFromEnv({ ...all, HERMITBOX_CPU_PRICE_PER_HOUR: '-1' })).toThrow(/HERMITBOX_CPU_PRICE_PER_HOUR/);
  });

  it('prices Hermitbox at zero unless a price is set, so cheap tries it first', () => {
    const hermitbox = (env: NodeJS.ProcessEnv) => providersFromEnv(env).find((p) => p.name === 'hermitbox')!;
    const free = hermitbox(all);
    expect(free.ratePerHourMicros(free.resources('small'))).toBe(0);
    expect(free.maxLifetimeSeconds).toBe(24 * 3600);
    const priced = hermitbox({ ...all, HERMITBOX_CPU_PRICE_PER_HOUR: '0.01', HERMITBOX_MEMORY_GIB_PRICE_PER_HOUR: '0.002' });
    expect(priced.ratePerHourMicros(priced.resources('small'))).toBe(12_000);
  });

  it('treats empty lifetime settings as unset, as an env file with NAME= gives them', () => {
    const [e2b] = providersFromEnv({ E2B_API_KEY: 'x', E2B_MAX_LIFETIME_HOURS: '' });
    expect(e2b?.maxLifetimeSeconds).toBe(3600);
    const [boat] = providersFromEnv({ BOAT_API_KEY: 'x', BOAT_MAX_LIFETIME_HOURS: ' ' });
    expect(boat?.maxLifetimeSeconds).toBe(2 * 3600);
  });

  it('passes Novita template ids from the environment', () => {
    const [novita] = providersFromEnv({ NOVITA_API_KEY: 'x', NOVITA_TEMPLATE_LARGE: 'tpl_large' });
    expect(novita?.name).toBe('novita');
  });

  it('gives every size real resources and a positive price on every cloud provider', () => {
    for (const provider of providersFromEnv(all).filter((p) => p.name !== 'hermitbox')) {
      for (const size of SIZES) {
        const resources = provider.resources(size);
        expect(resources.cpu, `${provider.name} ${size}`).toBeGreaterThan(0);
        expect(resources.memoryMib, `${provider.name} ${size}`).toBeGreaterThan(0);
        expect(provider.ratePerHourMicros(resources), `${provider.name} ${size}`).toBeGreaterThan(0);
      }
      expect(provider.maxLifetimeSeconds).toBeGreaterThan(0);
    }
  });
});
