import { KvmClient } from '../../lib/client.mjs';

// A KvmClient for tests. It carries a pin lookup, so it never reads ~/.kvm/cert.pin. Nothing else about it is changed.
//
// Why this exists (2026-11-28): a client built with `new KvmClient({ cachedOnly: true })` reads the real certificate pin
// from the home directory the moment it connects. Tests written that way passed on a machine that had pinned a KVM and
// failed on a clean one with KVM_CERT_UNPINNED, which is how GitHub's first CI run on this repository failed. Pinning
// itself is tested in tls-pin-policy.test.mjs; every other test builds its client from here.
//
//   const client = testClient();                              // isolated; pin it to a fixed certificate
//   const client = testClient({ pinLookup: () => null });     // to test the unpinned case
// The caller still mocks whatever network calls the test makes.
export function testClient(options = {}) {
  return new KvmClient({ cachedOnly: true, pinLookup: () => 'AA:BB', ...options });
}
