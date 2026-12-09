import {
  h2, paragraph, table, kwh, edit, noteField, textField, selectField,
  button, node, hourLabel, disclosure, states,
} from './dom.js';

const statusText = { open: '进行中', applied: '已办结' };

function demand(ok, message) {
  if (!ok) throw new Error(message);
}

function parseItems(text) {
  const entries = text.trim().split(/[\s,，]+/u).filter(Boolean);
  demand(entries.length > 0, '请填写至少一个错归时段，格式为 小时:电量。');
  const seen = new Set();
  return entries.map(entry => {
    const match = /^(\d{1,2}):(\d+)$/.exec(entry);
    demand(match, '错归时段格式应为 小时:电量，例如 10:20。');
    const hour = Number(match[1]);
    const kwhValue = Number(match[2]);
    demand(hour >= 0 && hour <= 23, '小时须在 00 至 23 之间。');
    demand(kwhValue >= 1 && kwhValue <= 500000, '错归电量须为 1 至 500000 的整数。');
    demand(!seen.has(hour), '同一小时只能登记一条错归记录。');
    seen.add(hour);
    return { hour, kwh: kwhValue };
  });
}

function buildHourRows(plan) {
  const covered = new Map();
  for (const allocation of plan.allocations) {
    const row = covered.get(allocation.hour) ?? { kwh: 0, lots: [] };
    row.kwh += allocation.kwh;
    row.lots.push(allocation.lot + ' ' + kwh(allocation.kwh));
    covered.set(allocation.hour, row);
  }
  return plan.load.map((load, hour) => {
    const c = covered.get(hour);
    return [hourLabel(hour), kwh(load), kwh(c?.kwh ?? 0), kwh(load - (c?.kwh ?? 0)), c?.lots.join('，') ?? '—'];
  });
}

function planDisclosure(side, label) {
  const rows = [
    ['撤回版', '第 ' + side.withdraw.version + ' 版（' + states.cancelled + '）'],
    ['重签版', '第 ' + side.reissue.version + ' 版'],
    ['重签覆盖', kwh(side.reissue.covered)],
  ];
  return disclosure(label + '待签发详情', [
    table(['项目', '内容'], rows, label + '版本'),
    table(['小时', '重签有效用量', '覆盖', '缺口', '采购来源'], buildHourRows(side.reissue), label + '分时'),
  ]);
}

function stepBody(step, handoffId, scope, write, report, refresh) {
  const body = node('div', { class: 'step-body' });
  body.append(
    planDisclosure(step.from, '交出方'),
    planDisclosure(step.to, '接收方'),
    paragraph('撤回与重签在同一办理中完成：先撤回双方当前签发，再按交接后的有效用量重签，' +
      '同一小时不会双占，也不会提前放出留给对方复核的量。'),
    edit('确认本步骤交接', [noteField('交接办理说明', 'note')], async values => {
      try {
        await write('handoff-step', {
          actor: 'ZHAO', id: handoffId, step: step.step, fingerprint: step.fingerprint,
          expectedFrom: step.from.withdraw.previous, expectedTo: step.to.withdraw.previous,
          note: values.note,
        }, receipt => '步骤 ' + receipt.step.step + ' 已办结，事由状态：' +
          (receipt.job.status === 'applied' ? '已办结' : '仍有后续时段待处理') + '。');
        refresh();
      } catch (error) {
        report(error);
      }
    }),
  );
  return body;
}

function stepCard(step, handoffId, scope, write, report, refresh) {
  const card = node('div', { class: 'handoff-step', 'data-step': step.step, 'data-status': step.status });
  card.append(paragraph((step.status === 'pending' ? '待处理 ' : '已核实 ') + '步骤 ' + step.step +
    ' · ' + hourLabel(step.hour) + ' · 错归 ' + kwh(step.kwh), { 'data-step-status': step.status }));
  if (step.status !== 'pending') {
    card.append(paragraph('交出方重签第 ' + step.fromVersion + ' 版，接收方重签第 ' + step.toVersion +
      ' 版，办理于 ' + step.appliedAt));
    return card;
  }
  card.append(button('重新核对该小时', async () => {
    try {
      const preview = await scope.read('handoff-preview', { id: handoffId });
      const fresh = preview.steps.find(row => row.step === step.step);
      card.querySelector('.step-body')?.remove();
      card.append(stepBody(fresh, handoffId, scope, write, report, refresh));
    } catch (error) {
      report(error);
    }
  }));
  card.append(stepBody(step, handoffId, scope, write, report, refresh));
  return card;
}

function evidenceTable(detail) {
  const rows = [];
  for (const account of detail.evidence) {
    for (const cert of account.certificates) {
      rows.push([
        account.title, '第 ' + cert.version + ' 版', states[cert.status] ?? cert.status,
        cert.readingRevision, cert.document,
        cert.correction ? ('交接' + cert.correction.step + ' ' +
          (cert.correction.kind === 'withdraw' ? '撤回' : '重签')) : '交接前签发',
      ]);
    }
  }
  return table(['客户', '凭证', '状态', '冻结计量版', '计量凭据', '交接标记'], rows, '凭证沿革与交接标记');
}

function openForm(peers, write, report) {
  return edit('登记交接事由', [
    textField('交接编号', 'id', { maxlength: 48, pattern: '[A-Z0-9][A-Z0-9_\\-]{0,47}' }),
    selectField('交出方', 'from', peers),
    noteField('错归时段（格式 小时:电量，多条用空格或逗号分隔，如 10:20 14:10）', 'items', { maxlength: 120 }),
    textField('交接核实凭据', 'document', { maxlength: 48, pattern: '[A-Z0-9][A-Z0-9_\\-]{0,47}' }),
    noteField('交接说明', 'note'),
  ], async values => {
    try {
      const items = parseItems(values.items);
      const peersMap = new Set(peers.map(([id]) => id));
      const to = peers.find(([id]) => id !== values.from)?.[0];
      demand(to && peersMap.has(values.from), '请选择同园区的交出方。');
      await write('handoffs', {
        actor: 'ZHAO', id: values.id, from: values.from, to,
        document: values.document, items, note: values.note,
      }, job => '已登记交接事由 ' + job.id + '，含 ' + job.adjustments.length + ' 个错归时段。');
    } catch (error) {
      report(error);
    }
  });
}

export async function render({ read, write, report, catalog, scope, refresh }) {
  const jobs = await read('handoffs');
  const peers = Object.entries(catalog.customers).filter(([, row]) => row.park === scope.park);
  const content = [
    h2('交接日更正'),
    paragraph(catalog.parks[scope.park] + ' · ' + scope.day +
      ' · 同一表计两位客户分时交接，按已核实的错归小时转移经认可的绿电量。'),
  ];

  if (!jobs.length) {
    content.push(paragraph('该服务日尚无交接事由。先登记已核实的错归时段。'));
  } else {
    content.push(table(['交接编号', '状态', '交出方', '接收方', '时段数', '待处理', '核实凭据'],
      jobs.map(job => [job.id, statusText[job.status], catalog.customers[job.from].title,
        catalog.customers[job.to].title, job.steps, job.pending, job.document]), '交接事由清单'));
  }
  content.push(openForm(peers, write, report));

  for (const job of jobs) {
    const detail = await read('handoff', { id: job.id });
    const box = node('div', { class: 'handoff-job', 'data-handoff': job.id, 'data-job-status': job.status });
    box.append(node('h3', {}, ['交接事由 ' + job.id + '（' + statusText[job.status] + '）']));
    box.append(paragraph('交出方 ' + catalog.customers[job.from].title + ' → 接收方 ' +
      catalog.customers[job.to].title + ' · 凭据 ' + job.document + ' · ' + job.note));
    box.append(paragraph('已核实 ' + job.applied + ' 个时段，待处理 ' + job.pending + ' 个时段。',
      { 'data-pending': job.pending }));
    if (job.status === 'open') {
      const preview = await read('handoff-preview', { id: job.id });
      for (const step of preview.steps) box.append(stepCard(step, job.id, scope, write, report, refresh));
    } else {
      for (const item of detail.adjustments) {
        box.append(node('div', { class: 'handoff-step', 'data-step': item.step, 'data-status': item.status }, [
          paragraph('已核实 步骤 ' + item.step + ' · ' + hourLabel(item.hour) + ' · 错归 ' + kwh(item.kwh) +
            ' · 交出方第 ' + item.fromVersion + ' 版 / 接收方第 ' + item.toVersion + ' 版',
            { 'data-step-status': item.status }),
        ]));
      }
    }
    box.append(disclosure('查看双方凭证沿革与当时各自用量', [evidenceTable(detail)]));
    content.push(box);
  }
  return content;
}
