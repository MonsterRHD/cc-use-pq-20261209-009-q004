import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../server.js';
import { sampleDay as day } from '../service/sample.js';

async function setup(t, options) {
  const directory = await mkdtemp(join(tmpdir(), 'green-http-'));
  const publicDir = join(directory, 'public');
  await mkdir(publicDir);
  const file = join(directory, 'ledger.json');
  const server = await start({ file, directory: publicDir, ...options });
  t.after(async () => {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function request(path, settings) {
    const response = await fetch(server.endpoint + path, settings);
    return {
      status: response.status,
      data: await response.json(),
      cache: response.headers.get('cache-control'),
    };
  }

  return {
    publicDir, endpoint: server.endpoint,
    async read(name, fields = {}) {
      return request('/api/' + name + '?' + new URLSearchParams({ day, account: 'MILL', park: 'LIN', ...fields }));
    },
    async post(name, body) {
      return request('/api/' + name, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ day, account: 'MILL', ...body }),
      });
    },
  };
}

test('更正、份额再分配和历史回查通过 HTTP 形成同一次业务链', async t => {
  const api = await setup(t);
  const original = await api.read('certificate');
  assert.equal(original.status, 200);
  assert.equal(original.data.state, 'review');
  assert.equal(original.data.packet.reading.document, 'M-MILL-09');
  const prior = await api.read('preview', { account: 'DATA' });
  const before = await api.read('reconciliation');
  assert.equal(before.data.totals.underReview, original.data.packet.covered);

  const plan = await api.read('preview');
  assert.equal(plan.data.reading.revision, 2);
  assert.equal(plan.data.hours.length, 24);
  assert.equal(plan.cache, 'no-store');
  const posted = { operation: 'SIGN-02', expected: 1, actor: 'ZHAO', fingerprint: plan.data.fingerprint, note: '同意重签' };
  const signed = await api.post('certificate', posted);
  assert.equal(signed.status, 201);
  assert.equal(signed.data.value.version, 2);
  const replay = await api.post('certificate', posted);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, { ...signed.data, replayed: true });
  const current = await api.read('certificate');
  assert.equal(current.data.state, 'current');
  const old = await api.read('certificate', { version: 1 });
  assert.equal(old.data.state, 'replaced');
  assert.deepEqual(old.data.packet, original.data.packet);

  const position = await api.read('reconciliation');
  assert.equal(position.data.totals.underReview, 0);
  const receiver = await api.read('certificate', { account: 'DATA' });
  assert.equal(receiver.status, 200);
  assert.equal(position.data.totals.occupied, signed.data.value.covered + receiver.data.packet.covered);
  assert.equal(position.data.totals.purchased, position.data.totals.available + position.data.totals.occupied);
  const after = await api.read('preview', { account: 'DATA' });
  assert.notEqual(after.data.fingerprint, prior.data.fingerprint);
  const differences = await api.read('compare', { first: 1, last: 2 });
  assert.equal(differences.status, 200);
  assert.equal(differences.data.covered, signed.data.value.covered - original.data.packet.covered);
  assert.ok(differences.data.rows.some(row => row.beforeLoad !== row.afterLoad));
});

test('相邻客户的并行签发不会重复使用同一小时份额', async t => {
  const api = await setup(t, { bootstrap: () => {} });
  for (const account of ['MILL', 'DATA']) {
    const intake = await api.post('readings', {
      account, operation: 'READ-' + account, actor: 'LI', revision: 1, document: 'DOC-' + account,
      load: Array(24).fill(10), comment: '初次计量',
    });
    assert.equal(intake.status, 201);
  }
  const purchase = await api.post('purchases', {
    operation: 'BUY-1', actor: 'XU', id: 'WIND-1', park: 'LIN', kind: 'wind',
    amount: Array(24).fill(10), supplier: '北风',
  });
  assert.equal(purchase.status, 201);
  const plans = await Promise.all(['MILL', 'DATA'].map(account => api.read('preview', { account })));
  assert.equal(plans[0].data.covered, 240);
  assert.equal(plans[1].data.covered, 240);
  const results = await Promise.all(plans.map(({ data: plan }) => api.post('certificate', {
    account: plan.account, fingerprint: plan.fingerprint, expected: 0,
    operation: 'ISSUE-' + plan.account, actor: 'ZHAO', note: '签发',
  })));
  assert.deepEqual(results.map(row => row.status).sort(), [201, 409]);
  const rejected = results.find(row => row.status === 409);
  assert.equal(rejected.data.error, 'plan-moved');
  const issued = results.find(row => row.status === 201).data.value.account;
  const other = issued === 'MILL' ? 'DATA' : 'MILL';
  const blocked = await api.read('preview', { account: other });
  assert.equal(blocked.data.covered, 0);
  const cancellation = await api.post('cancel', {
    account: issued, operation: 'CANCEL-1', actor: 'ZHAO', expected: 1, note: '客户撤回',
  });
  assert.equal(cancellation.status, 201);
  const retry = await api.read('preview', { account: other });
  assert.equal(retry.data.covered, 240);
  assert.ok(retry.data.hours.every(row => row.covered === 10));
});

test('错误 HTTP 输入有确定的公开结果，未占用本次业务号', async t => {
  const api = await setup(t);
  const bad = {
    operation: 'READ-AGAIN', actor: 'XU', revision: 3, document: 'R-MILL-3',
    load: Array(24).fill(14), comment: '第三版',
  };
  const denied = await api.post('readings', bad);
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error, 'role');
  const accepted = await api.post('readings', { ...bad, actor: 'LI' });
  assert.equal(accepted.status, 201);
  assert.equal(accepted.data.value.current, 3);
  const badVersion = await api.read('certificate', { version: '1.0' });
  assert.equal(badVersion.data.error, 'version');
  const missingCompare = await api.read('compare', { first: 1 });
  assert.equal(missingCompare.status, 422);
  const badPark = await api.read('readings', { park: 'missing' });
  assert.equal(badPark.status, 404);

  const cases = [
    { headers: {}, body: 'abc', expected: 415, code: 'content-type' },
    { headers: { 'Content-Type': 'application/json' }, body: '{', expected: 400, code: 'json' },
    { headers: { 'Content-Type': 'application/json' }, body: '[]', expected: 400, code: 'json' },
    { headers: { 'Content-Type': 'application/json' }, body: ' '.repeat(66000), expected: 413, code: 'body-limit' },
  ];
  for (const entry of cases) {
    const result = await fetch(api.endpoint + '/api/readings', {
      method: 'POST', headers: entry.headers, body: entry.body,
    });
    assert.equal(result.status, entry.expected);
    assert.equal((await result.json()).error, entry.code);
  }

  const notAllowed = await fetch(api.endpoint + '/api/preview', { method: 'DELETE' });
  assert.equal(notAllowed.status, 405);
  const unknown = await api.read('unknown');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.error, 'route');
});

test('交接日更正在 HTTP 入口原子办理、重放不重复扣减且历史可回查', async t => {
  const api = await setup(t);
  // 交接日基线：MILL 先重签，双方各持一张有效凭证。
  const plan = await api.read('preview');
  await assertMatch(await api.post('certificate', {
    operation: 'HAND-SIGN', expected: plan.data.certificateVersion,
    fingerprint: plan.data.fingerprint, actor: 'ZHAO', note: '交接前重签',
  }), 201);

  const opened = await api.post('handoffs', {
    operation: 'HAND-OPEN', id: 'H-1', from: 'MILL', to: 'DATA', document: 'H-DOC-1',
    items: [{ hour: 10, kwh: 12 }, { hour: 14, kwh: 6 }], actor: 'ZHAO', note: '交接核实',
  });
  assert.equal(opened.status, 201);
  assert.equal(opened.data.value.status, 'open');
  assert.equal(opened.data.value.adjustments.length, 2);

  // 交接期间普通计量收录被拒。
  const blocked = await api.post('readings', {
    operation: 'HAND-BLOCK', actor: 'LI', revision: 3, document: 'M-R3',
    load: Array(24).fill(5), comment: 'c',
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error, 'handoff-open');

  const preview = await api.read('handoff-preview', { id: 'H-1' });
  assert.equal(preview.status, 200);
  const first = preview.data.steps.find(row => row.status === 'pending');
  const millBefore = (await api.read('certificate')).data.packet;
  const dataBefore = (await api.read('certificate', { account: 'DATA' })).data.packet;
  assert.equal(first.from.reissue.load[10], millBefore.reading.load[10] - 12);
  assert.equal(first.to.reissue.load[10], dataBefore.reading.load[10] + 12);

  const stepBody = {
    operation: 'HAND-STEP-1', id: 'H-1', step: first.step, fingerprint: first.fingerprint,
    expectedFrom: first.from.withdraw.previous, expectedTo: first.to.withdraw.previous,
    actor: 'ZHAO', note: '交接步骤一',
  };
  const applied = await api.post('handoff-step', stepBody);
  assert.equal(applied.status, 201);
  assert.equal(applied.data.value.step.status, 'applied');
  assert.equal(applied.data.value.job.status, 'open');

  // 相同办理编号重放返回原回执，不再次扣减。
  const replay = await api.post('handoff-step', stepBody);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.deepEqual(replay.data.value, applied.data.value);

  // 同编号不同请求冲突。
  const conflict = await api.post('handoff-step', { ...stepBody, note: '改动内容' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error, 'operation-conflict');

  // 重开页面：事由仍在，第一步已核实、第二步待处理。
  const detail = await api.read('handoff', { id: 'H-1' });
  assert.equal(detail.data.pending, 1);
  assert.equal(detail.data.adjustments[0].status, 'applied');
  assert.equal(detail.data.adjustments[1].status, 'pending');

  // 接续办结第二步。
  const preview2 = await api.read('handoff-preview', { id: 'H-1' });
  const second = preview2.data.steps.find(row => row.status === 'pending');
  const finished = await api.post('handoff-step', {
    operation: 'HAND-STEP-2', id: 'H-1', step: second.step, fingerprint: second.fingerprint,
    expectedFrom: second.from.withdraw.previous, expectedTo: second.to.withdraw.previous,
    actor: 'ZHAO', note: '交接步骤二',
  });
  assert.equal(finished.status, 201);
  assert.equal(finished.data.value.job.status, 'applied');

  // 园区份额守恒，无双占。
  const recon = await api.read('reconciliation');
  assert.equal(recon.data.totals.purchased,
    recon.data.totals.occupied + recon.data.totals.available);

  // 历史证旧证号仍可查，沿革带交接标记。
  const old = await api.read('certificate', { version: 1 });
  assert.equal(old.status, 200);
  assert.equal(old.data.state, 'replaced');
  const history = await api.read('certificate-history');
  assert.ok(history.data.some(row => row.correction?.kind === 'withdraw'));
  assert.ok(history.data.some(row => row.correction?.kind === 'reissue'));
});

async function assertMatch(response, status) {
  assert.equal(response.status, status);
  return response;
}

test('入口和构建脚本使用不同缓存契约，HEAD 保持同样的资源元数据', async t => {
  const api = await setup(t);
  await mkdir(join(api.publicDir, 'assets'));
  await writeFile(join(api.publicDir, 'index.html'), '<main>核证台</main>');
  await writeFile(join(api.publicDir, 'assets', 'app-a.js'), 'export default 1;');
  const page = await fetch(api.endpoint);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.match(await page.text(), /核证台/);

  const asset = await fetch(api.endpoint + '/assets/app-a.js');
  const body = await asset.text();
  assert.match(body, /default 1/);
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=86400');
  const head = await fetch(api.endpoint + '/assets/app-a.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(body));
  assert.equal(await head.text(), '');
  const absent = await fetch(api.endpoint + '/assets/absent.js');
  assert.equal(absent.status, 404);
});
