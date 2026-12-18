import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * `retireLegacyCrowdsec`: eine Installation von vor dem Profil `crowdsec`
 * schaltet CrowdSec nach dem Update einmal ab. Ohne `haproxy.cfg` (wie auf
 * diesem Rechner) nimmt das Abschalten den kurzen Weg: Marke setzen, Container
 * anhalten, Protokoll.
 */

const world = vi.hoisted(() => ({
  audits: [] as string[],
  docker: [] as string[],
  replica: false,
}));

vi.mock('@/lib/audit', () => ({
  logAudit: vi.fn(async (entry: { action: string; details: string }) => {
    world.audits.push(`${entry.action}: ${entry.details}`);
  }),
}));

vi.mock('@/lib/docker', async (original) => ({
  ...(await original<typeof import('@/lib/docker')>()),
  engine: {
    start: vi.fn(async (name: string) => void world.docker.push(`start ${name}`)),
    stop: vi.fn(async (name: string) => void world.docker.push(`stop ${name}`)),
  },
}));

vi.mock('@/lib/sync/role', async (original) => ({
  ...(await original<typeof import('@/lib/sync/role')>()),
  isReplica: vi.fn(async () => world.replica),
}));

vi.mock('@/lib/crowdsec/setup', async (original) => ({
  ...(await original<typeof import('@/lib/crowdsec/setup')>()),
  // Die echte schriebe Dateien nach /var/log.
  writeCrowdsecFiles: vi.fn(() => ({ mounted: true, crowdsecChanged: false, bouncerChanged: false })),
}));

const dir = mkdtempSync(join(tmpdir(), 'hapm-crowdsec-retire-'));
process.env.HAPM_CROWDSEC_DIR = dir;

const { retireLegacyCrowdsec, setCrowdsecEnabled } = await import('@/lib/crowdsec/actions');
const { crowdsecDisabled, legacyCrowdsecRetired } = await import('@/lib/crowdsec/paths');

const actor = { userId: 'system', userEmail: 'system' };
const throttle = globalThis as unknown as { __hapmCrowdsecRetireAt?: number };

afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
  delete process.env.HAPM_COMPOSE_PROFILES;
  delete process.env.HAPM_CROWDSEC_OFF;
  for (const name of ['hapm-disabled', 'hapm-experimental']) rmSync(join(dir, name), { force: true });
  throttle.__hapmCrowdsecRetireAt = 0;
  world.audits = [];
  world.docker = [];
  world.replica = false;
});

/** Das Anhalten läuft im Hintergrund weiter. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('retireLegacyCrowdsec', () => {
  it('schaltet mit einer alten docker-compose.yml einmal ab, danach nicht wieder', async () => {
    expect(await retireLegacyCrowdsec(actor)).toMatch(/experimentell/);
    await settle();
    expect(crowdsecDisabled()).toBe(true);
    expect(world.audits).toEqual(['crowdsec_switched: CrowdSec: aus']);
    expect(world.docker).toEqual(['stop hapm-crowdsec-bouncer', 'stop hapm-crowdsec']);

    // Der nächste Abgleich sieht: aus. Erst jetzt die Marke.
    expect(legacyCrowdsecRetired()).toBe(false);
    expect(await retireLegacyCrowdsec(actor)).toBeNull();
    expect(legacyCrowdsecRetired()).toBe(true);

    // Wieder eingeschaltet: bleibt an.
    await setCrowdsecEnabled({ enabled: true }, actor);
    throttle.__hapmCrowdsecRetireAt = 0;
    world.audits = [];
    expect(await retireLegacyCrowdsec(actor)).toBeNull();
    expect(crowdsecDisabled()).toBe(false);
    expect(world.audits).toEqual([]);
  });

  it('wer gleich nach dem Abschalten wieder einschaltet, behält es auch', async () => {
    await retireLegacyCrowdsec(actor);
    await settle();
    await setCrowdsecEnabled({ enabled: true }, actor);
    throttle.__hapmCrowdsecRetireAt = 0;
    expect(await retireLegacyCrowdsec(actor)).toBeNull();
    expect(crowdsecDisabled()).toBe(false);
  });

  it('nicht mit der neuen docker-compose.yml: dort ist CrowdSec gewählt', async () => {
    process.env.HAPM_COMPOSE_PROFILES = 'crowdsec';
    expect(await retireLegacyCrowdsec(actor)).toBeNull();
    expect(crowdsecDisabled()).toBe(false);
    expect(world.audits).toEqual([]);
  });

  it('nicht, wenn CrowdSec abgewählt war', async () => {
    process.env.HAPM_CROWDSEC_OFF = '1';
    expect(await retireLegacyCrowdsec(actor)).toBeNull();
    expect(existsSync(join(dir, 'hapm-disabled'))).toBe(false);
  });

  it('versucht es nach einem Fehlschlag erst nach einer halben Stunde wieder', async () => {
    expect(await retireLegacyCrowdsec(actor)).not.toBeNull();
    await settle();
    rmSync(join(dir, 'hapm-disabled'));
    expect(await retireLegacyCrowdsec(actor)).toBeNull();
    expect(world.audits).toHaveLength(1);
  });
});
