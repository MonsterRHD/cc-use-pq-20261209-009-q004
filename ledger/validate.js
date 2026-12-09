import { isDeepStrictEqual } from 'node:util';
import { customers, kinds, parks, roles, from, count, code, date, slots, note, sum } from '../meters/rules.js';
import { availability } from '../matching/purchase.js';

function check(ok, message) {
  if (!ok) throw new Error('账本校验失败：' + message);
}

function record(value) {
  return value && Object.getPrototypeOf(value) === Object.prototype;
}

function timestamp(value) {
  check(typeof value === 'string' && !Number.isNaN(Date.parse(value)), '无效记录时间');
}

function checkReadings(readings) {
  const documents = new Map();
  for (const [identity, list] of Object.entries(readings)) {
    check(Array.isArray(list) && list.length, '空计量记录');
    let last = 0;
    for (const row of list) {
      from(customers, row.account, '用电户');
      date(row.day);
      check(identity === row.account + '/' + row.day, '计量归属不一致');
      count(row.revision, '计量版本', last + 1, 9999);
      last = row.revision;
      code(row.document, '计量凭据');
      check(!documents.has(row.document) || documents.get(row.document) === identity, '计量凭据归属重叠');
      documents.set(row.document, identity);
      slots(row.load, '计量电量');
      note(row.comment);
      timestamp(row.at);
    }
  }
}

function checkLots(lots) {
  for (const [id, row] of Object.entries(lots)) {
    check(code(id, '采购凭证') === row.id, '采购编号不一致');
    from(parks, row.park, '园区');
    from(kinds, row.kind, '电源类别');
    date(row.day);
    check(sum(slots(row.amount, '采购量')) > 0, '采购量为空');
    note(row.supplier, '供应方', 80);
    timestamp(row.at);
  }
}

function checkAllocations(packet, lots) {
  const hourly = Array(24).fill(0);
  const used = new Set();
  for (const portion of packet.allocations) {
    const lot = lots[portion.lot];
    check(lot && lot.park === packet.park && lot.day === packet.day && lot.kind === portion.kind, '采购归属不一致');
    const hour = count(portion.hour, '小时', 0, 23);
    count(portion.kwh, '核证量', 1, lot.amount[hour]);
    check(!used.has(lot.id + '/' + hour), '同凭证份额重复');
    used.add(lot.id + '/' + hour);
    hourly[hour] += portion.kwh;
    check(hourly[hour] <= packet.reading.load[hour], '小时覆盖超出用量');
    check(!packet.kind || packet.kind === lot.kind, '指定电源与证据不符');
  }
  check(packet.covered === sum(hourly), '覆盖合计不一致');
}

function checkFrozenReading(packet, original) {
  if (packet.correction) {
    check(original && original.revision === packet.reading.revision &&
      original.document === packet.reading.document && original.account === packet.reading.account &&
      original.day === packet.reading.day && original.comment === packet.reading.comment,
      '交接凭证冻结计量无法追溯');
    check(Array.isArray(packet.reading.load) && packet.reading.load.length === 24 &&
      packet.reading.load.every(value => Number.isInteger(value) && value >= 0), '交接凭证分时无效');
  } else {
    check(isDeepStrictEqual(original, packet.reading), '凭证冻结计量无法追溯');
  }
}

function checkCertificates(data) {
  const scopes = new Set();
  for (const [identity, list] of Object.entries(data.certificates)) {
    check(Array.isArray(list) && list.length, '空凭证历史');
    let previous = null;
    for (const packet of list) {
      const customer = from(customers, packet.account, '用电户');
      check(identity === packet.account + '/' + date(packet.day) && customer.park === packet.park, '凭证归属不一致');
      check(packet.version === (previous?.version ?? 0) + 1 && packet.previous === (previous?.version ?? null), '凭证版本断链');
      check(roles[packet.actor] === 'certifier', '经办岗位不符');
      note(packet.note);
      timestamp(packet.at);
      if (packet.kind !== null) from(kinds, packet.kind, '电源类别');
      const original = data.readings[identity]?.find(row => row.revision === packet.reading.revision);
      checkFrozenReading(packet, original);
      check(packet.total === sum(packet.reading.load), '凭证用电总量不一致');
      check(typeof packet.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(packet.fingerprint), '缺少核证依据');
      check(Array.isArray(packet.allocations), '份额集合无效');
      checkAllocations(packet, data.lots);
      if (packet.status === 'issued') {
        check(packet.covered > 0, '空签发');
      } else {
        check(packet.status === 'cancelled' && previous?.status === 'issued' && packet.allocations.length === 0 &&
          isDeepStrictEqual(packet.reading, previous.reading) && packet.kind === previous.kind &&
          packet.fingerprint === previous.fingerprint, '无效撤回');
      }
      if (packet.correction) {
        check(['withdraw', 'reissue'].includes(packet.correction.kind) &&
          typeof packet.correction.handoff === 'string' &&
          count(packet.correction.step, '交接步骤', 1, 24), '交接更正标记无效');
      }
      previous = packet;
      scopes.add(packet.park + '/' + packet.day);
    }
  }
  for (const scope of scopes) {
    const [park, day] = scope.split('/');
    availability(data, park, day);
  }
}

function findPacket(data, account, day, version) {
  return data.certificates[account + '/' + day]?.find(row => row.version === version) ?? null;
}

function checkHandoffs(data) {
  const handoffs = data.handoffs ?? {};
  const referenced = new Set();
  for (const [id, job] of Object.entries(handoffs)) {
    check(code(id, '交接编号') === job.id, '交接编号不一致');
    date(job.day);
    const giver = from(customers, job.from, '交出方');
    const receiver = from(customers, job.to, '接收方');
    check(giver.park === receiver.park && job.park === giver.park &&
      isDeepStrictEqual(job.accounts, [job.from, job.to]), '交接双方归属不一致');
    code(job.document, '交接核实凭据');
    note(job.note);
    timestamp(job.at);
    check(['open', 'applied'].includes(job.status), '交接状态无效');
    check(Array.isArray(job.adjustments) && job.adjustments.length, '交接缺少错归时段');
    // 以交接首个撤回包冻结的有效用量为基准（交接开始前各自凭证冻结的分时表），
    // 逐步骤累加已核实的错归转移，重建每一步重签时应冻结的有效分时用量。
    const baseline = {};
    const steps = new Set();
    for (const item of job.adjustments) {
      count(item.step, '交接步骤', 1, 24);
      check(!steps.has(item.step), '交接步骤重复');
      steps.add(item.step);
      count(item.hour, '错归小时', 0, 23);
      count(item.kwh, '错归电量', 1, 500000);
      check(item.from === job.from && item.to === job.to, '交接时段双方不一致');
      if (item.status === 'pending') {
        check(job.status === 'open' && item.appliedAt === null && item.operation === null &&
          item.fromVersion === null && item.toVersion === null, '待办交接步骤状态不一致');
      } else {
        check(item.status === 'applied', '交接步骤状态无效');
        timestamp(item.appliedAt);
        code(item.operation, '交接办理编号');
        check(!Object.hasOwn(data.operations, item.operation) || data.operations[item.operation],
          '交接办理缺少回执');
        const fromReissue = findPacket(data, job.from, job.day, item.fromVersion);
        const toReissue = findPacket(data, job.to, job.day, item.toVersion);
        check(fromReissue?.correction?.handoff === id && toReissue?.correction?.handoff === id &&
          fromReissue.correction.step === item.step && toReissue.correction.step === item.step &&
          fromReissue.correction.side === 'from' && toReissue.correction.side === 'to' &&
          fromReissue.correction.kind === 'reissue' && toReissue.correction.kind === 'reissue',
          '交接重签凭证无法追溯');
        referenced.add(id + ':' + item.step + ':from');
        referenced.add(id + ':' + item.step + ':to');
        const fromWithdraw = findPacket(data, job.from, job.day, item.fromVersion - 1);
        const toWithdraw = findPacket(data, job.to, job.day, item.toVersion - 1);
        check(fromWithdraw?.correction?.handoff === id && toWithdraw?.correction?.handoff === id &&
          fromWithdraw.correction.kind === 'withdraw' && toWithdraw.correction.kind === 'withdraw',
          '交接撤回凭证无法追溯');
        if (item.step === 1) {
          baseline[job.from] = fromWithdraw.reading.load.slice();
          baseline[job.to] = toWithdraw.reading.load.slice();
        }
        check(baseline[job.from] && baseline[job.to], '交接基准用量缺失');
        const expectedFrom = baseline[job.from].slice();
        const expectedTo = baseline[job.to].slice();
        // 每一步的重签包冻结“基准用量叠加截至本步（含本步）的错归转移”。
        for (const done of job.adjustments.filter(row => row.status === 'applied' && row.step <= item.step)) {
          expectedFrom[done.hour] -= done.kwh;
          expectedTo[done.hour] += done.kwh;
        }
        check(expectedFrom.every(value => value >= 0) && expectedTo.every(value => value >= 0),
          '交接电量超出原始用量');
        check(isDeepStrictEqual(fromReissue.reading.load, expectedFrom) &&
          isDeepStrictEqual(toReissue.reading.load, expectedTo),
          '交接有效用量与核实的错归转移不一致');
      }
    }
    const pending = job.adjustments.filter(item => item.status === 'pending').length;
    check((job.status === 'applied') === (pending === 0), '交接办结状态与步骤不一致');
    check(typeof job.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(job.fingerprint), '交接摘要无效');
    availability(data, job.park, job.day);
  }
  for (const [identity, list] of Object.entries(data.certificates)) {
    for (const packet of list) {
      if (packet.correction) {
        check(handoffs[packet.correction.handoff], '交接更正凭证缺少事由');
        check(referenced.has(packet.correction.handoff + ':' + packet.correction.step + ':' +
          (packet.account === handoffs[packet.correction.handoff].from ? 'from' : 'to')),
          '交接更正凭证没有对应办结步骤');
      }
    }
  }
}

export function validateLedger(data) {
  check(record(data) && data.schema === 1, '无法识别的账本版本');
  for (const key of ['readings', 'lots', 'certificates', 'handoffs', 'operations']) {
    check(record(data[key]), '无效集合 ' + key);
  }
  checkReadings(data.readings);
  checkLots(data.lots);
  checkCertificates(data);
  checkHandoffs(data);
  const sequence = count(data.sequence, '写入序号', 0, Number.MAX_SAFE_INTEGER);
  const receipts = new Set();
  for (const [operation, row] of Object.entries(data.operations)) {
    code(operation, '办理编号');
    check(typeof row.digest === 'string' && /^[0-9a-f]{64}$/.test(row.digest), '办理摘要无效');
    check(record(row.result) && Object.hasOwn(row.result, 'value'), '回执缺失');
    const serial = count(row.result.sequence, '回执序号', 1, sequence);
    check(!receipts.has(serial), '回执序号重复');
    receipts.add(serial);
  }
  check(receipts.size === sequence, '回执序号断链');
}
