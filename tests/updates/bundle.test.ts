import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUNDLED_COMPONENTS,
  bundleRelation,
  bundledImage,
  bundledVersion,
  sameRepository,
  versionFromReference,
} from '@/lib/updates/bundle';

/**
 * Die Fassungen, die HAPM mitbringt, stehen in `lib/updates/bundle.json`. Was
 * Compose bei der Installation holt und was das Dockerfile unter `/opt/acme.sh`
 * legt, muss dasselbe sein: sonst tauschte HAPM gleich nach der Installation
 * die Container, die Compose eben angelegt hat.
 */

const ROOT = join(__dirname, '..', '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

describe('bundle.json und die Stellen, die es kennen müssen', () => {
  it('nennt für jedes Abbild einen festen Tag, nie latest oder lts', () => {
    for (const component of ['haproxy', 'crowdsec', 'crowdsec-bouncer'] as const) {
      expect(versionFromReference(bundledImage(component)), component).not.toBeNull();
    }
    expect(bundledVersion('acme')).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('docker-compose.yml holt dieselben Abbilder', () => {
    const compose = read('docker-compose.yml');
    expect(compose).toContain(`\${HAPROXY_IMAGE:-${bundledImage('haproxy')}}`);
    expect(compose).toContain(`\${CROWDSEC_IMAGE:-${bundledImage('crowdsec')}}`);
    expect(compose).toContain(`\${CROWDSEC_BOUNCER_IMAGE:-${bundledImage('crowdsec-bouncer')}}`);
    expect(compose).not.toMatch(/image: \$\{(HAPROXY|CROWDSEC|CROWDSEC_BOUNCER)_IMAGE:-[^}]*:(latest|lts)\}/);
  });

  it('der Dev-Stack und der Prüfstack ebenso', () => {
    const dev = read('docker-compose.dev.yml');
    for (const component of ['haproxy', 'crowdsec', 'crowdsec-bouncer'] as const) {
      expect(dev).toContain(`image: ${bundledImage(component)}`);
    }
    expect(read('scripts/verify/compose.yml')).toContain(`image: ${bundledImage('haproxy')}`);
  });

  it('das Dockerfile legt acme.sh in der Fassung aus bundle.json ab', () => {
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain('COPY lib/updates/bundle.json');
    expect(dockerfile).toContain(`require('/tmp/bundle.json').acme`);
    expect(dockerfile).not.toMatch(/ACME_VERSION=master/);
  });

  it('gleicht in einer Reihenfolge an, in der HAProxy zuletzt kommt', () => {
    expect(BUNDLED_COMPONENTS.at(-1)).toBe('haproxy');
    expect(BUNDLED_COMPONENTS).not.toContain('hapm');
  });
});

describe('versionFromReference', () => {
  it('liest die Nummer aus dem Tag, mit und ohne v', () => {
    expect(versionFromReference('crowdsecurity/crowdsec:v1.8.3')).toBe('1.8.3');
    expect(versionFromReference('haproxy:3.4.9')).toBe('3.4.9');
    expect(versionFromReference('haproxy:3.4')).toBe('3.4');
  });

  it('kennt bei lts und latest keine Nummer', () => {
    expect(versionFromReference('haproxy:lts')).toBeNull();
    expect(versionFromReference('crowdsecurity/spoa-bouncer')).toBeNull();
  });
});

describe('sameRepository', () => {
  it('sieht Docker Hub mit und ohne Vorsilbe als dasselbe', () => {
    expect(sameRepository('haproxy:lts', 'docker.io/library/haproxy:3.4.9')).toBe(true);
    expect(sameRepository('haproxy:lts', 'haproxytech/haproxy-debian:3.4')).toBe(false);
    expect(sameRepository('registry.example.org/haproxy:3.4.9', 'haproxy:3.4.9')).toBe(false);
  });
});

describe('bundleRelation', () => {
  const image = bundledImage('haproxy');
  const version = bundledVersion('haproxy');

  it('derselbe Tag ist dieselbe Fassung', () => {
    expect(bundleRelation('haproxy', { reference: image, version: null })).toBe('same');
  });

  it('lts mit derselben Nummer ist dieselbe Fassung und wird nicht getauscht', () => {
    expect(bundleRelation('haproxy', { reference: 'haproxy:lts', version })).toBe('same');
  });

  it('dasselbe Abbild unter anderem Tag ist dieselbe Fassung', () => {
    expect(bundleRelation('crowdsec-bouncer', { reference: 'crowdsecurity/spoa-bouncer:latest', version: null, sameImage: true })).toBe('same');
  });

  it('eine ältere oder unbekannte Fassung wird angeglichen', () => {
    expect(bundleRelation('haproxy', { reference: 'haproxy:lts', version: '3.2.1' })).toBe('differs');
    expect(bundleRelation('crowdsec-bouncer', { reference: 'crowdsecurity/spoa-bouncer:latest', version: null })).toBe('differs');
    expect(bundleRelation('acme', { reference: null, version: '3.0.0' })).toBe('differs');
  });

  it('eine nachweislich neuere bleibt stehen', () => {
    expect(bundleRelation('haproxy', { reference: 'haproxy:lts', version: '99.0.0' })).toBe('newer');
    expect(bundleRelation('crowdsec', { reference: 'crowdsecurity/crowdsec:latest', version: '99.0.0' })).toBe('newer');
    expect(bundleRelation('acme', { reference: null, version: '99.0.0' })).toBe('newer');
  });

  it('ein Abbild aus einem anderen Repository bleibt stehen, auch wenn es älter ist', () => {
    expect(bundleRelation('haproxy', { reference: 'haproxytech/haproxy-debian:2.8', version: '2.8.1' })).toBe('foreign');
  });

  it('acme.sh in derselben Nummer ist dieselbe Fassung', () => {
    expect(bundleRelation('acme', { reference: null, version: bundledVersion('acme') })).toBe('same');
  });
});
