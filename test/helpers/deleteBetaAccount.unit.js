'use strict';

const assert = require('assert').strict;
const { promises: fs } = require('fs');
const { tmpdir } = require('os');
const path = require('path');
const { deleteBetaAccount, parseArguments } = require('../../deploy/scripts/delete-beta-account');

const OWNER = '100000000000000000000001';
const OTHER = '200000000000000000000002';

describe('Beta account deletion', function() {
  let root;
  let data;
  let users;
  let records;
  let writes;
  let args;

  beforeEach(async function() {
    root = await fs.mkdtemp(path.join(process.env.TEST_TMP_ROOT || tmpdir(), 'beta-delete-'));
    users = new Map([[OWNER, { email: 'first@example.test' }], [OTHER, { email: 'second@example.test' }]]);
    records = { [OWNER]: { boards: 3, communicators: 2 }, [OTHER]: { boards: 1, communicators: 1 } };
    writes = [];
    const emailFor = id => users.get(id).email;
    data = {
      findUser: async id => users.get(id),
      hasOtherUser: async () => false,
      careBlocked: async () => false,
      count: async id => records[id],
      revoke: async id => writes.push(['revoke', id]),
      async cleanup(id, email) {
        assert.equal(email, emailFor(id));
        writes.push(['cleanup', id]);
        records[id] = { boards: 0, communicators: 0 };
      },
      async deleteUser(id) {
        writes.push(['deleteUser', id]);
        users.delete(id);
      }
    };
    args = { id: OWNER, root, data, mounts: async () => [] };
    for (const id of users.keys()) {
      await fs.mkdir(path.join(root, id));
      await fs.writeFile(path.join(root, id, 'media.png'), 'fixture');
    }
  });

  afterEach(async function() {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it('defaults to dry-run and verifies counts without writes', async function() {
    assert.deepEqual(parseArguments([OWNER]), { id: OWNER, apply: false });
    assert.deepEqual(await deleteBetaAccount(args), {
      mode: 'dry-run', before: { users: 1, boards: 3, communicators: 2, media: 1 }
    });
    assert.deepEqual(writes, []);
    assert.equal((await fs.readdir(path.join(root, OWNER))).length, 1);
    assert.throws(() => parseArguments(['../wrong', '--apply']), /Usage/);
  });

  it('deletes only the target account and uses fresh lookups to verify zero', async function() {
    const result = await deleteBetaAccount({ ...args, apply: true });
    assert.deepEqual(result.after, { users: 0, boards: 0, communicators: 0, media: 0 });
    assert.deepEqual(writes.map(event => event[0]), ['revoke', 'cleanup', 'deleteUser']);
    assert.equal(users.size, 1);
    assert.deepEqual(records[OTHER], { boards: 1, communicators: 1 });
    assert.deepEqual(await fs.readdir(root), [OTHER]);
    assert.equal(await fs.readFile(path.join(root, OTHER, 'media.png'), 'utf8'), 'fixture');
  });

  it('can resume with detached media when database cleanup fails', async function() {
    const cleanup = data.cleanup;
    data.cleanup = async () => { throw new Error('simulated interruption'); };
    await assert.rejects(deleteBetaAccount({ ...args, apply: true }), /interruption/);
    assert.ok(users.has(OWNER));
    assert.equal((await fs.readdir(path.join(root, '.delete-' + OWNER))).length, 1);
    data.cleanup = cleanup;
    const result = await deleteBetaAccount({ ...args, apply: true });
    assert.deepEqual(result.after, { users: 0, boards: 0, communicators: 0, media: 0 });
  });

  it('fails closed for Care relationships and mounted or linked account media', async function() {
    data.careBlocked = async () => true;
    await assert.rejects(deleteBetaAccount({ ...args, apply: true }), /Care account closure/);
    data.careBlocked = async () => false;
    const mounts = async () => [path.join(root, OWNER, 'media.png')];
    await assert.rejects(deleteBetaAccount({ ...args, apply: true, mounts }), /Mount found/);
    await fs.link(path.join(root, OTHER, 'media.png'), path.join(root, OWNER, 'link.png'));
    await assert.rejects(deleteBetaAccount({ ...args, apply: true }), /Unsafe account media entry/);
    assert.deepEqual(writes, []);
  });
});
