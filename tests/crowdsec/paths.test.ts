import { afterEach, describe, expect, it } from 'vitest';
import { crowdsecInStack } from '@/lib/crowdsec/paths';

const saved = { profiles: process.env.HAPM_COMPOSE_PROFILES, off: process.env.HAPM_CROWDSEC_OFF };

function env(profiles: string | undefined, off: string | undefined) {
  if (profiles === undefined) delete process.env.HAPM_COMPOSE_PROFILES;
  else process.env.HAPM_COMPOSE_PROFILES = profiles;
  if (off === undefined) delete process.env.HAPM_CROWDSEC_OFF;
  else process.env.HAPM_CROWDSEC_OFF = off;
}

afterEach(() => env(saved.profiles, saved.off));

describe('crowdsecInStack', () => {
  it('nur mit dem Profil crowdsec, wenn Compose die Profile durchreicht', () => {
    env('', undefined);
    expect(crowdsecInStack()).toBe(false);
    env('crowdsec', undefined);
    expect(crowdsecInStack()).toBe(true);
    env('monitoring, crowdsec', undefined);
    expect(crowdsecInStack()).toBe(true);
    env('crowdsec-alt', undefined);
    expect(crowdsecInStack()).toBe(false);
  });

  it('mit einer docker-compose.yml von davor wie bisher: dabei, außer abgewählt', () => {
    env(undefined, undefined);
    expect(crowdsecInStack()).toBe(true);
    env(undefined, '');
    expect(crowdsecInStack()).toBe(true);
    env(undefined, '1');
    expect(crowdsecInStack()).toBe(false);
  });

  it('die neue Datei reicht HAPM_CROWDSEC_OFF nicht mehr durch, eine alte Zeile zählt nicht', () => {
    env('', '1');
    expect(crowdsecInStack()).toBe(false);
    env('crowdsec', '1');
    expect(crowdsecInStack()).toBe(true);
  });
});
