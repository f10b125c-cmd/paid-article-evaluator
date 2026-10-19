import test from 'node:test';
import assert from 'node:assert/strict';
import { registerLaunchAgent } from '../src/pipeline/launchd.mjs';

test('同じ定義の再登録はそのままにし、登録済みの定義変更はbootoutして置き換える', async () => {
  const calls = [], options = { artifact: 'candidate', destination: 'installed', uid: 501,
    runner: async o => { calls.push(o.args); return { code: o.args[0] === 'print' ? 0 : 0 }; },
    read: async path => path === 'candidate' ? 'new' : 'new', copy: async () => assert.fail('同じ定義はコピーしない') };
  assert.equal((await registerLaunchAgent(options)).alreadyRegistered, true);
  assert.deepEqual(calls, [['print', 'gui/501/jp.article-evaluator.pipeline']]);

  const outcomes = [0, 0, 113, 0, 0]; let index = 0, copied = false;
  calls.length = 0;
  const updated = await registerLaunchAgent({ ...options,
    runner: async o => { calls.push(o.args); return { code: outcomes[index++] }; },
    read: async path => path === 'candidate' ? 'new' : 'old',
    copy: async () => { copied = true; },
    write: async () => assert.fail('successful update should not roll back'),
  });
  assert.deepEqual(updated, { alreadyRegistered: false, updated: true });
  assert.equal(copied, true);
  assert.deepEqual(calls, [
    ['print', 'gui/501/jp.article-evaluator.pipeline'],
    ['bootout', 'gui/501/jp.article-evaluator.pipeline'],
    ['print', 'gui/501/jp.article-evaluator.pipeline'],
    ['bootstrap', 'gui/501', 'installed'],
    ['print', 'gui/501/jp.article-evaluator.pipeline'],
  ]);
});

test('未登録ならplistを置いてbootstrapし、登録状態をprintで確認する', async () => {
  const calls = []; let copied = false;
  const options = { artifact: 'candidate', destination: 'installed', uid: 501,
    runner: async o => { calls.push(o.args); return { code: o.args[0] === 'print' && calls.length === 1 ? 113 : 0 }; },
    copy: async () => { copied = true; } };
  assert.deepEqual(await registerLaunchAgent(options), { alreadyRegistered: false, updated: false });
  assert.equal(copied, true);
  assert.deepEqual(calls, [
    ['print', 'gui/501/jp.article-evaluator.pipeline'],
    ['bootstrap', 'gui/501', 'installed'],
    ['print', 'gui/501/jp.article-evaluator.pipeline'],
  ]);
});

test('変更後のbootstrapに失敗した場合は元のplistを復元して再登録する', async () => {
  const outcomes = [0, 0, 113, 1, 0]; let index = 0, restored;
  await assert.rejects(registerLaunchAgent({ artifact: 'candidate', destination: 'installed', uid: 501,
    runner: async () => ({ code: outcomes[index++] }),
    read: async path => path === 'candidate' ? 'new' : 'old', copy: async () => {},
    write: async (_path, contents) => { restored = contents; } }), /LAUNCHD_BOOTSTRAP_FAILED/);
  assert.equal(restored, 'old');
  assert.equal(index, outcomes.length);
});

test('launchctl状態を読めないときは未登録と推測せず、失敗したbootstrapも成功にしない', async () => {
  let copied = false;
  await assert.rejects(registerLaunchAgent({ artifact: 'candidate', destination: 'installed', uid: 501,
    runner: async () => ({ code: 70, stderr: 'sysmond service not found' }), copy: async () => { copied = true; } }), /LAUNCHD_STATUS_UNAVAILABLE/);
  assert.equal(copied, false);
  await assert.rejects(registerLaunchAgent({ artifact: 'candidate', destination: 'installed', uid: 501,
    runner: async o => ({ code: o.args[0] === 'print' ? 113 : 1 }), copy: async () => { copied = true; } }), /LAUNCHD_BOOTSTRAP_FAILED/);
  assert.equal(copied, true);
});
