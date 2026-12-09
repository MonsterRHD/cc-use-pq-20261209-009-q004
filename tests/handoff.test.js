import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyLedger } from '../ledger/store.js';
import { validateLedger } from '../ledger/validate.js';
import { loadSample, sampleDay as day } from '../service/sample.js';
import { currentPlan } from '../matching/allocate.js';
import { reconcile } from '../matching/reconcile.js';
import { certificate, historyOf, issue } from '../attest/certificates.js';
import { acceptReading } from '../meters/readings.js';
import {
  applyHandoff, handoffDetail, handoffPreview, listHandoffs, openHandoff,
} from '../attest/handoff.js';

const at = '2026-12-09T08:00:00.000Z';

function seeded() {
  const data = emptyLedger();
  loadSample(data);
  // 交接日双方都已持有有效凭证：MILL 先按 rev2 重签。
  const plan = currentPlan(data, 'MILL', day);
  issue(data, { account: 'MILL', day, expected: 1, fingerprint: plan.fingerprint, actor: 'ZHAO', note: '重签' }, at);
  return data;
}

function open(data, id = 'HAND-1', items = [{ hour: 10, kwh: 15 }]) {
  return openHandoff(data, {
    id, day, from: 'MILL', to: 'DATA', document: 'HAND-DOC-' + id, items, note: '交接日错归更正',
  }, at);
}

function applyFirst(data, id = 'HAND-1') {
  const preview = handoffPreview(data, id);
  const step = preview.steps.find(row => row.status === 'pending');
  return applyHandoff(data, {
    id, step: step.step, fingerprint: step.fingerprint,
    expectedFrom: step.from.withdraw.previous, expectedTo: step.to.withdraw.previous,
    operation: 'APPLY-' + id + '-' + step.step, actor: 'ZHAO', note: '交接办理',
  }, at);
}

test('交接登记要求双方持有效凭证、同园区且错归量可承接', () => {
  const data = seeded();
  assert.throws(() => openHandoff(data, { id: 'H', day, from: 'MILL', to: 'COLD',
    document: 'D', items: [{ hour: 1, kwh: 1 }], note: 'x' }, at), { code: 'handoff-accounts' });
  assert.throws(() => openHandoff(data, { id: 'H', day, from: 'MILL', to: 'MILL',
    document: 'D', items: [{ hour: 1, kwh: 1 }], note: 'x' }, at), { code: 'handoff-accounts' });
  assert.throws(() => openHandoff(data, { id: 'H', day, from: 'MILL', to: 'DATA',
    document: 'D', items: [{ hour: 3, kwh: 99999 }], note: 'x' }, at), { code: 'handoff-quota' });
  assert.throws(() => openHandoff(data, { id: 'H', day, from: 'MILL', to: 'DATA',
    document: 'D', items: [{ hour: 3, kwh: 1 }, { hour: 3, kwh: 2 }], note: 'x' }, at), { code: 'handoff-items' });
  const job = open(data);
  assert.equal(job.status, 'open');
  assert.deepEqual(job.accounts, ['MILL', 'DATA']);
  assert.throws(() => open(data), { code: 'handoff-exists' });
  assert.throws(() => openHandoff(data, { id: 'HAND-2', day, from: 'MILL', to: 'DATA',
    document: 'D2', items: [{ hour: 11, kwh: 5 }], note: 'x' }, at), { code: 'handoff-open' });
});

test('交接期间计量收录与普通签发被拦下，避免凭据与份额错位', () => {
  const data = seeded();
  open(data);
  assert.throws(() => issue(data, { account: 'MILL', day, expected: 9, fingerprint: 'x',
    actor: 'ZHAO', note: 'x' }, at), { code: 'handoff-open' });
  assert.throws(() => acceptReading(data, { account: 'MILL', day, revision: 3, document: 'M-R3',
    load: Array(24).fill(5), comment: 'c' }, at), { code: 'handoff-open' });
});

test('单步交接原子撤回并重签双方，错归电量按核实结果转移且无双占', () => {
  const data = seeded();
  const beforeMill = certificate(data, 'MILL', day).packet;
  const beforeData = certificate(data, 'DATA', day).packet;
  const before = reconcile(data, 'LIN', day);
  open(data);
  const preview = handoffPreview(data, 'HAND-1');
  const step = preview.steps[0];
  // 预览给出撤回与重签版本及覆盖量。
  assert.equal(step.from.withdraw.status, 'cancelled');
  assert.equal(step.from.reissue.status, 'issued');
  assert.ok(step.from.reissue.load[10] === beforeMill.reading.load[10] - 15);
  assert.ok(step.to.reissue.load[10] === beforeData.reading.load[10] + 15);

  const result = applyFirst(data);
  assert.equal(result.packets.length, 4);
  assert.equal(result.job.status, 'applied');
  const mill = certificate(data, 'MILL', day).packet;
  const receiver = certificate(data, 'DATA', day).packet;
  assert.equal(mill.reading.load[10], beforeMill.reading.load[10] - 15);
  assert.equal(receiver.reading.load[10], beforeData.reading.load[10] + 15);
  // 错归小时之外的用量与来源保持原归属。
  for (let hour = 0; hour < 24; hour++) {
    if (hour === 10) continue;
    assert.equal(mill.reading.load[hour], beforeMill.reading.load[hour]);
    assert.equal(receiver.reading.load[hour], beforeData.reading.load[hour]);
  }
  // 园区份额守恒：没有双占。
  const after = reconcile(data, 'LIN', day);
  assert.equal(after.totals.purchased, after.totals.occupied + after.totals.available);
  assert.equal(before.totals.purchased, after.totals.purchased);
  // 同一事由办结后不能重复扣减。
  assert.throws(() => applyHandoff(data, {
    id: 'HAND-1', step: 1, fingerprint: step.fingerprint,
    expectedFrom: result.step.fromVersion, expectedTo: result.step.toVersion,
    operation: 'APPLY-AGAIN', actor: 'ZHAO', note: 'x',
  }, at), { code: 'handoff-closed' });
  validateLedger(data);
});

test('多步交接逐时段办理，已核实与待处理范围清楚，重开页面可接续', () => {
  const data = seeded();
  open(data, 'HAND-M', [{ hour: 10, kwh: 15 }, { hour: 14, kwh: 8 }]);
  const detail0 = handoffDetail(data, 'HAND-M');
  assert.equal(detail0.pending, 2);
  applyFirst(data, 'HAND-M');
  const mid = handoffDetail(data, 'HAND-M');
  assert.equal(mid.status, 'open');
  assert.equal(mid.pending, 1);
  assert.equal(mid.adjustments[0].status, 'applied');
  assert.equal(mid.adjustments[1].status, 'pending');
  // 接续办理剩余步骤。
  applyFirst(data, 'HAND-M');
  const done = handoffDetail(data, 'HAND-M');
  assert.equal(done.status, 'applied');
  assert.equal(done.pending, 0);
  validateLedger(data);
  const listed = listHandoffs(data, day);
  assert.deepEqual(listed.map(j => [j.id, j.status, j.pending, j.applied]),
    [['HAND-M', 'applied', 0, 2]]);
});

test('交接重签依据变化时拒绝旧指纹，办理前外部结果保持已完成的有效处置', () => {
  const data = seeded();
  open(data);
  const stale = handoffPreview(data, 'HAND-1').steps[0];
  // 用不匹配的指纹办理应被拒。
  assert.throws(() => applyHandoff(data, {
    id: 'HAND-1', step: 1, fingerprint: 'a'.repeat(64),
    expectedFrom: stale.from.withdraw.previous, expectedTo: stale.to.withdraw.previous,
    operation: 'STALE', actor: 'ZHAO', note: 'x',
  }, at), { code: 'plan-moved' });
  // 被拒后事由仍待处理，凭证未变化。
  assert.equal(handoffDetail(data, 'HAND-1').pending, 1);
  assert.equal(certificate(data, 'MILL', day).packet.version, stale.from.withdraw.previous);
  // 凭证版本被外部改动时也要重新核对。
  assert.throws(() => applyHandoff(data, {
    id: 'HAND-1', step: 1, fingerprint: stale.fingerprint,
    expectedFrom: 999, expectedTo: stale.to.withdraw.previous,
    operation: 'MOVED', actor: 'ZHAO', note: 'x',
  }, at), { code: 'certificate-moved' });
});

test('交接历史证按旧证号可查，沿革保留交接撤回与重签标记', () => {
  const data = seeded();
  const baseline = certificate(data, 'MILL', day).packet;
  open(data);
  applyFirst(data);
  const old = certificate(data, 'MILL', day, baseline.version);
  assert.equal(old.state, 'replaced');
  assert.deepEqual(old.packet, baseline);
  assert.equal(old.packet.correction, undefined);
  const records = historyOf(data, 'MILL', day);
  const kinds = records.map(row => row.correction?.kind ?? null);
  assert.ok(kinds.includes('withdraw') && kinds.includes('reissue'));
  const detail = handoffDetail(data, 'HAND-1');
  assert.ok(detail.evidence.some(account => account.certificates.some(cert => cert.correction)));
  validateLedger(data);
});
