import assert from 'node:assert/strict';
import { previousDay, showView, workingDay } from './check.js';

export async function intake(page) {
  const meter = await showView(page, 'meter');
  await meter.getByRole('spinbutton', { name: '计量版本' }).fill('3');
  await meter.getByLabel('计量凭据').fill('M-MILL-09-R3');
  await meter.getByLabel('00 至 23 时用量').fill(Array(24).fill('70').join(' '));
  await meter.getByLabel('收录说明').fill('用于核对新收录后各办理工作区的版本关系');
  await meter.getByRole('button', { name: '收录计量' }).click();
  await page.getByRole('status').filter({ hasText: '已收录，当前使用第 3 版。' }).waitFor();
  const procurement = await showView(page, 'purchase');
  const before = Number(await procurement.locator('[data-available]').getAttribute('data-available'));
  await procurement.getByLabel('采购凭证', { exact: true }).fill('NEW-WIND-09');
  await procurement.getByLabel('供应方').fill('沿江风场');
  await procurement.getByLabel('电源类别').selectOption('wind');
  await procurement.getByLabel('00 至 23 时采购量').fill(Array(24).fill('25').join(','));
  await procurement.getByRole('button', { name: '收录采购' }).click();
  await page.getByRole('status').filter({ hasText: '已登记 NEW-WIND-09' }).waitFor();
  await procurement.locator('[data-available="' + (before + 600) + '"]').waitFor();
  const occupied = await procurement.getByText(/待复核凭证仍占用/).innerText();
  const plan = await showView(page, 'preview');
  const covered = Number(await plan.locator('[data-covered]').getAttribute('data-covered'));
  assert.ok(covered > 1200);
  return { before, available: before + 600, occupied, covered };
}

// 窄屏移动端交接日更正：先使双方各持有效凭证，再登记两个错归时段，
// 办理第一步后重新打开页面，确认已核实与待处理范围可辨，再办结第二步。
export async function handoff(page) {
  // MILL 当前计量为 rev2，先重签使其成为有效凭证（DATA 在合成资料中已持有效凭证）。
  const preview = await showView(page, 'preview');
  await preview.getByLabel('签发说明').fill('交接日前重签');
  await preview.getByRole('button', { name: '确认签发' }).click();
  await page.locator('#status [data-state="current"]').waitFor();

  const desk = await showView(page, 'handoff');
  await desk.getByLabel('交接编号', { exact: true }).fill('MOBILE-HAND');
  await desk.locator('select[name="from"]').selectOption('MILL');
  await desk.getByLabel(/^错归时段/).fill('10:12 14:6');
  await desk.getByLabel('交接核实凭据').fill('MOBILE-DOC');
  await desk.getByLabel('交接说明').fill('移动端交接核实');
  await desk.getByRole('button', { name: '登记交接事由' }).click();
  await page.getByRole('status').filter({ hasText: '已登记交接事由 MOBILE-HAND' }).waitFor();

  const job = page.locator('.handoff-job[data-handoff="MOBILE-HAND"]');
  await job.locator('[data-pending="2"]').waitFor();
  const first = job.locator('.handoff-step[data-step="1"]');
  await first.getByLabel('交接办理说明').fill('移动端步骤一');
  await first.getByRole('button', { name: '确认本步骤交接' }).click();
  await page.getByRole('status').filter({ hasText: /步骤 1 已办结/ }).waitFor();
  await job.locator('.handoff-step[data-step="1"][data-status="applied"]').waitFor();

  // 第二次打开同一事由（另一位经办接续）：已核实与待处理范围应清晰可辨。
  await page.reload({ waitUntil: 'load' });
  await page.locator('#summary[aria-busy="false"]').waitFor();
  const reopenedDesk = await showView(page, 'handoff');
  const reopened = reopenedDesk.locator('.handoff-job[data-handoff="MOBILE-HAND"]');
  await reopened.locator('[data-pending="1"]').waitFor();
  assert.equal(await reopened.locator('.handoff-step[data-status="applied"]').count(), 1);
  assert.equal(await reopened.locator('.handoff-step[data-status="pending"]').count(), 1);
  await reopened.getByText('查看双方凭证沿革与当时各自用量').click();
  const evidence = await reopened.getByRole('region', { name: '凭证沿革与交接标记' })
    .locator('tbody tr').count();
  assert.ok(evidence >= 4);

  const second = reopened.locator('.handoff-step[data-step="2"]');
  await second.getByLabel('交接办理说明').fill('移动端步骤二');
  await second.getByRole('button', { name: '确认本步骤交接' }).click();
  await page.getByRole('status').filter({ hasText: /已办结/ }).waitFor();
  await reopened.locator('[data-pending="0"]').waitFor();
  assert.equal(await reopened.getAttribute('data-job-status'), 'applied');
  return { evidence, finalStatus: 'applied' };
}

export const scenarioMap = Object.freeze({
  working: workingDay, previous: previousDay, intake, handoff,
});

export function oops(error) {
  console.error(error);
  process.exitCode = 1;
}
