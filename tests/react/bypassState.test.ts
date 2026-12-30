import { describe, expect, it, vi } from 'vitest';

describe('runtime bypass across package entries', () => {
  // The build has `splitting: false`: every entry carries its own copy of the
  // module. A module registry reset reproduces that.
  it('is one state for every copy of the module', async () => {
    const handlersCopy = await import('../../src/react/bypassState.js');
    vi.resetModules();
    const panelCopy = await import('../../src/react/bypassState.js');
    expect(panelCopy.bypass).not.toBe(handlersCopy.bypass);

    panelCopy.bypass('user');
    expect(handlersCopy.isRuntimeBypassed('user')).toBe(true);
    handlersCopy.resetBypassState();
    expect(panelCopy.isRuntimeBypassed('user')).toBe(false);
  });
});
