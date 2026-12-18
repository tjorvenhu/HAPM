import { describe, it, expect } from 'vitest';
import { settingsPatch, withDefaults } from '@/lib/settings';
import { readSettingsInput } from '@/lib/settings-actions';

/**
 * Selbsttätig aktualisiert sich nur noch HAPM. HAProxy, CrowdSec und acme.sh
 * kommen in der Fassung, die HAPM mitbringt (`lib/updates/bundle.ts`).
 * Eine Zeile von vor dem Schalter hatte eine Liste je Bestandteil: wer dort
 * etwas selbsttätig aktualisieren ließ, bekommt HAPM selbsttätig.
 */

const encrypt = (text: string) => text;

describe('withDefaults: autoUpdate', () => {
  it('schaltet es für eine neue Installation ein', () => {
    expect(withDefaults({}).autoUpdate).toBe(true);
  });

  it('übernimmt eine alte Liste: etwas darin heißt an, leer heißt aus', () => {
    expect(withDefaults({ autoUpdate: ['acme', 'haproxy'] as never }).autoUpdate).toBe(true);
    expect(withDefaults({ autoUpdate: [] as never }).autoUpdate).toBe(false);
  });

  it('übernimmt den Schalter von vor der Liste und gibt ihn nicht weiter', () => {
    const off = withDefaults({ autoUpdateHaproxy: false } as never);
    expect(off.autoUpdate).toBe(false);
    expect('autoUpdateHaproxy' in off).toBe(false);
    expect(withDefaults({ autoUpdateHaproxy: true } as never).autoUpdate).toBe(true);
  });

  it('nimmt einen gespeicherten Schalter, wie er ist', () => {
    expect(withDefaults({ autoUpdate: false }).autoUpdate).toBe(false);
  });
});

describe('autoUpdate über die API', () => {
  it('setzt den Schalter', () => {
    const current = withDefaults({});
    expect(settingsPatch({ autoUpdate: false }, current, encrypt).autoUpdate).toBe(false);
    expect(settingsPatch({ autoUpdate: true }, current, encrypt).autoUpdate).toBe(true);
  });

  it('lehnt die Liste je Bestandteil und den alten Schalter für HAProxy ab, statt sie still zu übergehen', () => {
    expect(() => readSettingsInput({ autoUpdate: ['haproxy'] })).toThrow();
    expect(() => readSettingsInput({ autoUpdateHaproxy: true })).toThrow();
    expect(readSettingsInput({ autoUpdate: true }).autoUpdate).toBe(true);
  });
});
