// A reference ASI provider for the conformance kit: in memory, OS-neutral, configurable per capability. It is the
// proof that a provider other than the default fits the contract, and the tool of the negative tests (a provider
// that lies about access, reports unknown capabilities, or throws). Never shipped.
export function mockAsiProvider({ states, info, throwOn, calls = [] } = {}) {
  const capabilities = states ?? [
    { id: 'system.info', version: 1, access: 'read', scope: 'system', availability: 'available' },
    { id: 'system.power', version: 1, access: 'control', scope: 'system', availability: 'available' },
  ];
  return {
    descriptor: { id: 'test.asi.mock', version: '0.1.0', asi: 1, title: 'Mock system provider' },
    calls,
    async describe() { return { target: { kind: 'host', id: 'mock-host', label: 'Mock host' }, capabilities }; },
    async invoke(request) {
      calls.push(request);
      if (throwOn === request.capability) throw new Error('/secret/host/path exploded');
      if (request.capability === 'system.info') return info ?? { osFamily: 'test-family', osName: 'Test OS', osVersion: '1', architecture: 'test-arch' };
      if (request.capability === 'system.power') return { changed: true };
      throw new Error('unknown');
    },
  };
}
