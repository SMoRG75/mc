import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultProfileFor, profilesFor, type ProfileDto } from '../src/shared/protocol';
import { codesetOf } from '../src/zowe/version';
import { SessionManager } from '../src/zowe/sessions';

const profile = (name: string, type: string, isDefault = false): ProfileDto => ({ name, type, isDefault });

const config = [
  profile('test', 'zosmf'),
  profile('prod', 'zosmf', true),
  profile('test-rse', 'rse', true),
  profile('tso', 'tso', true),
];

/** A session manager whose profiles come from a list instead of zowe.config.json. */
class ListedProfiles extends SessionManager {
  constructor(private readonly listed: ProfileDto[]) {
    super();
  }

  override profiles(): Promise<ProfileDto[]> {
    return Promise.resolve(this.listed);
  }
}

test('a z/OS world lists its z/OSMF and RSE profiles, and none of another type', () => {
  assert.deepEqual(profilesFor('ds', config).map((p) => p.name), ['test', 'prod', 'test-rse']);
});

test('a world with profiles but no default takes its first, as an mqi profile has none', () => {
  assert.equal(defaultProfileFor('mq', [...config, profile('qm1', 'mqi'), profile('qm2', 'mqi')])?.name, 'qm1');
  assert.equal(defaultProfileFor('mq', [profile('qm1', 'mqi'), profile('qm2', 'mqi', true)])?.name, 'qm2');
  assert.equal(defaultProfileFor('mq', config), undefined);
});

test('the local disk lists no profiles', () => {
  assert.deepEqual(profilesFor('local', config), []);
});

test('the default of a z/OS world is the z/OSMF default, and the RSE one without it', () => {
  assert.equal(defaultProfileFor('jes', config)?.name, 'prod');
  assert.equal(defaultProfileFor('jes', [profile('test', 'zosmf'), profile('test-rse', 'rse', true)])?.name, 'test-rse');
  assert.equal(defaultProfileFor('jes', [profile('tso', 'tso', true)]), undefined);
  assert.equal(defaultProfileFor('local', config), undefined);
});

test('a world keeps a profile it can be on, and the default and unknown names', async () => {
  const sessions = new ListedProfiles(config);
  assert.equal(await sessions.fits('uss', 'test'), true);
  assert.equal(await sessions.fits('uss', 'test-rse'), true);
  assert.equal(await sessions.fits('uss', ''), true);
  assert.equal(await sessions.fits('uss', 'gone'), true);
});

test('a world does not take over a profile of a type it cannot use', async () => {
  const sessions = new ListedProfiles(config);
  assert.equal(await sessions.fits('local', 'test'), false);
  assert.equal(await sessions.fits('local', 'test-rse'), false);
});

test('a USS file\'s tag is read from what chtag prints, and from RSE API\'s bare answer', () => {
  assert.equal(codesetOf('b binary  T=off /u/x'), 'binary');
  assert.equal(codesetOf('t ISO8859-1   T=on  /u/x'), 'ISO8859-1');
  assert.equal(codesetOf('t IBM-1047    T=on  /u/x'), 'IBM-1047');
  assert.equal(codesetOf('m IBM-1047    T=off /u/x'), 'IBM-1047');
  assert.equal(codesetOf('- untagged    T=off /u/UTF-8'), undefined, 'the path is not the tag');
  assert.equal(codesetOf('UTF-8'), 'UTF-8');
  assert.equal(codesetOf('binary'), 'binary');
  assert.equal(codesetOf('untagged'), undefined);
  assert.equal(codesetOf(''), undefined);
});
