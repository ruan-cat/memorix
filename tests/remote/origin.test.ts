import { describe, expect, it } from 'vitest';
import { normalizeRemoteOrigin } from '../../src/remote/origin.js';

const source = 'https://atlas.example.invalid/Team/library';

describe('remote Git origin identity', () => {
  it.each([
    source, `${source}.git`, 'https://ATLAS.example.invalid:443/Team/library.git',
    'git@atlas.example.invalid:Team/library.git', 'ssh://git@ATLAS.example.invalid/Team/library',
    'ssh://git@atlas.example.invalid:22/Team/library.git',
  ])('preserves the same identity for %s', value => {
    expect(normalizeRemoteOrigin(value)).toBe(source);
  });

  it('preserves the host, subgroup and path spelling', () => {
    expect(normalizeRemoteOrigin('git@harbor.example.invalid:Team/library.git')).toBe('https://harbor.example.invalid/Team/library');
    expect(normalizeRemoteOrigin('git@atlas.example.invalid:org/Team/library.git')).toBe('https://atlas.example.invalid/org/Team/library');
    expect(normalizeRemoteOrigin('https://atlas.example.invalid/team/library')).not.toBe(source);
  });

  it.each([
    '', 'Team/library', '/home/client/library', 'file:///home/client/library', 'git://atlas.example.invalid/Team/library',
    'git@shortcut:Team/library.git', 'https://user@atlas.example.invalid/Team/library',
    'ssh://other@atlas.example.invalid/Team/library', 'ssh://git@atlas.example.invalid:2222/Team/library',
    'https://atlas.example.invalid:8443/Team/library', `${source}?ref=v1`, `${source}#main`,
    `${source}/`, `${source}/..`, `${source}/./child`, `${source}//child`, `${source}%2fchild`,
    `${source}.git.git`, ` ${source}`, `${source}\n`,
  ])('declines an ambiguous origin %s', value => {
    expect(normalizeRemoteOrigin(value)).toBeNull();
  });
});
