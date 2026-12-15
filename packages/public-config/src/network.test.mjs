import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isLanHost } from './network.ts';

describe('isLanHost', () => {
  it('allows loopback hosts and addresses', () => {
    for (const host of [
      'localhost',
      'LOCALHOST',
      'localhost:5173',
      'localhost.',
      'foo.localhost',
      'sub.foo.localhost:8080',
      '127.0.0.1',
      '127.0.0.1:80',
      '127.255.255.254',
      '::1',
      '[::1]',
      '[::1]:8080',
      '0:0:0:0:0:0:0:1',
    ]) {
      assert.equal(isLanHost(host), true, `expected ${host} to be allowed`);
    }
  });

  it('allows RFC1918 and link-local IPv4 ranges and rejects adjacent public IPv4s', () => {
    // 10.0.0.0/8
    assert.equal(isLanHost('10.0.0.1'), true);
    assert.equal(isLanHost('10.255.255.254:80'), true);
    // 172.16.0.0/12 (only 172.16..31)
    assert.equal(isLanHost('172.16.0.1'), true);
    assert.equal(isLanHost('172.31.255.254:8080'), true);
    assert.equal(isLanHost('172.15.255.255'), false);
    assert.equal(isLanHost('172.32.0.1'), false);
    assert.equal(isLanHost('172.0.0.1'), false);
    // 192.168.0.0/16
    assert.equal(isLanHost('192.168.0.1'), true);
    assert.equal(isLanHost('192.168.178.50:80'), true);
    assert.equal(isLanHost('192.169.0.1'), false);
    // 169.254.0.0/16
    assert.equal(isLanHost('169.254.1.10'), true);
    assert.equal(isLanHost('169.255.1.10'), false);
    // Public IPv4
    assert.equal(isLanHost('8.8.8.8'), false);
    assert.equal(isLanHost('1.1.1.1:443'), false);
  });

  it('allows private and link-local IPv6 (fc00::/7, fe80::/10) and IPv4-mapped private IPv6', () => {
    for (const host of [
      'fc00::1',
      '[fc00::1]',
      'fd12::3',
      '[fd12::3]',
      '[fd12::3]:8080',
      'fe80::1',
      '[fe80::1]',
      '[fe80::1%eth0]:80',
      '[febf:ffff::1]',
      '::ffff:192.168.1.5',
      '[::ffff:10.0.0.1]:80',
    ]) {
      assert.equal(isLanHost(host), true, `expected ${host} to be allowed`);
    }

    for (const host of [
      '2001:db8::1',
      '[2001:db8::1]',
      '[feb0::1]', // note: fe80::/10 is fe80..febf, feb0 IS inside fe80..febf!
    ]) {
      // feb0 is inside fe80::/10 (0xfeb0 & 0xffc0 === 0xfe80), fec0 is outside
      if (host === '[feb0::1]') {
        assert.equal(isLanHost(host), true);
      } else {
        assert.equal(isLanHost(host), false, `expected ${host} to be rejected`);
      }
    }
    assert.equal(isLanHost('fec0::1'), false);
    assert.equal(isLanHost('fbff::1'), false);
    assert.equal(isLanHost('fe7f::1'), false);
    assert.equal(isLanHost('[::ffff:8.8.8.8]'), false);
  });

  it('allows local DNS/mDNS suffixes and rejects public domains', () => {
    for (const host of [
      'fluidnc.local',
      'fluidnc.local.',
      'cam.local:8080',
      'printer.lan',
      'cnc.home',
      'router.home.arpa',
      'api.internal',
      'host.localdomain',
      'fritz.fritz.box',
    ]) {
      assert.equal(isLanHost(host), true, `expected ${host} to be allowed`);
    }

    for (const host of [
      '.local',
      'local',
      'example.com',
      'camnc.app',
      'notlocal.com',
      'evil.local.example.com',
      '',
      '   ',
      '192.168.1.1/path',
      'user@192.168.1.1',
      '999.999.999.999',
    ]) {
      assert.equal(isLanHost(host), false, `expected ${host} to be rejected`);
    }
  });

  it('controls bare single-label hostnames via options.allowSingleLabel', () => {
    assert.equal(isLanHost('fluidnc'), false);
    assert.equal(isLanHost('fluidnc:80'), false);
    assert.equal(isLanHost('fluidnc', { allowSingleLabel: false }), false);
    assert.equal(isLanHost('fluidnc', { allowSingleLabel: true }), true);
    assert.equal(isLanHost('cam:8000', { allowSingleLabel: true }), true);
    assert.equal(isLanHost('example.com', { allowSingleLabel: true }), false);
  });
});
