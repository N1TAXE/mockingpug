import { describe, expect, it } from 'vitest';
import { headerName, normalizeOrigin } from '../../src/cli/cloud/appIdentity.js';

describe('headerName', () => {
  it('sends ASCII names as they are and encodes what a header cannot carry', () => {
    for (const name of ['my-app', 'My App (2)', 'a_b.c+d&e']) expect(headerName(name)).toBe(name);
    for (const name of ['Проект', 'café', '100%', '日本']) {
      const header = headerName(name);
      expect(new Headers({ x: header }).get('x')).toBe(header);
      expect(decodeURIComponent(header)).toBe(name);
    }
  });
});

describe('normalizeOrigin (R28: one App-Id per repo)', () => {
  it('collapses ssh, https and dirty forms of the same repo to one host/owner/repo', () => {
    const canonical = 'github.com/team/app';
    expect(normalizeOrigin('git@github.com:team/app.git')).toBe(canonical);
    expect(normalizeOrigin('https://github.com/team/app')).toBe(canonical);
    expect(normalizeOrigin('https://github.com/team/app.git/')).toBe(canonical);
    expect(normalizeOrigin('ssh://git@github.com:22/team/app.git')).toBe(canonical);
    expect(normalizeOrigin('https://user:token@github.com:443/team/app.git')).toBe(canonical);
  });

  it('lower-cases the host but keeps path case (owner/repo is significant on GitLab)', () => {
    expect(normalizeOrigin('https://GitHub.com/team/app')).toBe('github.com/team/app');
    expect(normalizeOrigin('git@gitlab.com:Team/App.git')).toBe('gitlab.com/Team/App');
  });

  it('handles a self-hosted host with a port', () => {
    expect(normalizeOrigin('https://git.internal:8443/group/sub/repo.git')).toBe('git.internal/group/sub/repo');
  });
});
