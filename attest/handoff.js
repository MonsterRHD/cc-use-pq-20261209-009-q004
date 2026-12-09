import { createHash } from 'node:crypto';
import { customers, code, count, date, demand, from, note, sum } from '../meters/rules.js';
import { readingOf } from '../meters/readings.js';
import { lotsFor } from '../matching/purchase.js';
import { currentPlan } from '../matching/allocate.js';

const correctionKinds = { withdraw: '交接撤回', reissue: '交接重签' };

export function handoffIdentity(data,id) {
  const job=data.handoffs?.[id];
  demand(job,'handoff','该交接事由不存在',404);
  return job;
}

export function assertNoOpenHandoff(data,account,day) {
  for(const job of Object.values(data.handoffs??{})) {
    demand(job.status!=='open'||job.day!==day||!job.accounts.includes(account),
      'handoff-open','该客户当日有交接更正进行中，先完成交接步骤再签发',409);
  }
}

function parseItems(input) {
  demand(Array.isArray(input.items)&&input.items.length>0,'handoff-items','缺少已核实的错归时段',422);
  const seen=new Set();
  return input.items.map((row,index)=>{
    const hour=count(row?.hour,'错归小时',0,23);
    const kwh=count(row?.kwh,'错归电量',1,500000);
    demand(!seen.has(hour),'handoff-items','同一小时只能登记一条错归记录',422);
    seen.add(hour);
    return { step:index+1,hour,kwh };
  });
}

function jobFingerprint(job) {
  return createHash('sha256').update(JSON.stringify({
    id:job.id,day:job.day,from:job.from,to:job.to,document:job.document,
    adjustments:job.adjustments.map(row=>({
      step:row.step,hour:row.hour,kwh:row.kwh,status:row.status,
      fromVersion:row.fromVersion,toVersion:row.toVersion,
    })),
  })).digest('hex');
}

export function openHandoff(data,input,at) {
  const id=code(input.id,'交接编号');
  demand(!data.handoffs?.[id],'handoff-exists','该交接编号已登记',409);
  const day=date(input.day);
  const fromAccount=input.from;
  const toAccount=input.to;
  demand(typeof fromAccount==='string'&&typeof toAccount==='string'&&fromAccount!==toAccount,
    'handoff-accounts','交接双方须是两个不同用电户',422);
  const giver=from(customers,fromAccount,'交出方');
  const receiver=from(customers,toAccount,'接收方');
  demand(giver.park===receiver.park,'handoff-accounts','交接双方须在同一园区共用同一表计与供给',422);
  for(const account of [fromAccount,toAccount]) {
    const reading=readingOf(data,account,day);
    demand(reading,'reading-missing',customers[account].title+' 当日计量尚未收录',409);
    const latest=data.certificates[account+'/'+day]?.at(-1);
    demand(latest?.status==='issued','certificate-missing',customers[account].title+' 须持有当前有效凭证才能办理交接',409);
    assertNoOpenHandoff(data,account,day);
  }
  const document=code(input.document,'交接核实凭据');
  const items=parseItems(input);
  const giverReading=readingOf(data,fromAccount,day);
  const lots=lotsFor(data,giver.park,day);
  for(const item of items) {
    demand(giverReading.load[item.hour]>=item.kwh,'handoff-quota',
      item.hour+' 时交出方用量不足以移交 '+item.kwh+' kWh',422);
    const purchased=sum(lots.map(lot=>lot.amount[item.hour]));
    const receiverLoad=readingOf(data,toAccount,day).load[item.hour];
    demand(receiverLoad+item.kwh<=purchased,'handoff-quota',
      item.hour+' 时园区采购份额不足以承接交接电量',422);
  }
  const job={
    id,day,park:giver.park,from:fromAccount,to:toAccount,
    accounts:[fromAccount,toAccount],document,status:'open',
    note:note(input.note,'交接说明'),at,
    adjustments:items.map(item=>({
      ...item,from:fromAccount,to:toAccount,status:'pending',
      appliedAt:null,operation:null,fromVersion:null,toVersion:null,fingerprint:null,
    })),
  };
  data.handoffs[id]=job;
  job.fingerprint=jobFingerprint(job);
  return job;
}

function latestIssued(data,account,day) {
  const packet=data.certificates[account+'/'+day]?.at(-1);
  demand(packet?.status==='issued','certificate-moved','该客户当前凭证已变化，请重新核对交接',409);
  return packet;
}

function withdrawPacket(previous,job,item,side,actor,noteText,at) {
  return {
    account:previous.account,day:previous.day,park:previous.park,
    version:previous.version+1,status:'cancelled',previous:previous.version,
    kind:previous.kind,at,actor,note:noteText,
    reading:structuredClone(previous.reading),allocations:[],
    total:previous.total,covered:0,fingerprint:previous.fingerprint,
    correction:{handoff:job.id,step:item.step,side,kind:'withdraw'},
  };
}

function reissuePacket(previous,withdraw,plan,job,item,side,actor,noteText,at) {
  const reading=structuredClone(previous.reading);
  reading.load=plan.effectiveLoad;
  return {
    account:plan.account,day:plan.day,park:plan.park,
    version:withdraw.version+1,status:'issued',previous:withdraw.version,
    kind:plan.kind,at,actor,note:noteText,
    reading,allocations:plan.allocations,total:plan.total,covered:plan.covered,
    fingerprint:plan.fingerprint,
    correction:{handoff:job.id,step:item.step,side,kind:'reissue'},
  };
}

// 在给定账本状态上执行一个交接步骤：先撤回双方当前签发，再按交接后的有效用量分别重签。
// 撤回与重签在同一办理中完成，份额不会出现双占，也不会提前放出留给对方的量。
function performStep(state,job,item,actor,noteText,at) {
  const noteTextFinal=note(noteText,'交接办理说明');
  const packets=[];
  for(const [account,side] of [[item.from,'from'],[item.to,'to']]) {
    const previous=latestIssued(state,account,job.day);
    const withdraw=withdrawPacket(previous,job,item,side,actor,noteTextFinal,at);
    state.certificates[account+'/'+job.day].push(withdraw);
    packets.push(withdraw);
    const plan=currentPlan(state,account,job.day,previous.kind,item.step);
    demand(plan.covered>0,'unmatched','交接后该客户在此时段没有可签发的绿电覆盖量',409);
    const reissue=reissuePacket(previous,withdraw,plan,job,item,side,actor,noteTextFinal,at);
    state.certificates[account+'/'+job.day].push(reissue);
    packets.push(reissue);
  }
  return packets;
}

function stepFingerprint(packets) {
  return createHash('sha256').update(JSON.stringify(packets.map(packet=>({
    account:packet.account,status:packet.status,version:packet.version,previous:packet.previous,
    kind:packet.kind,readingRevision:packet.reading.revision,load:packet.reading.load,
    covered:packet.covered,allocations:packet.allocations,correction:packet.correction,
  })))).digest('hex');
}

function planSummary(packet) {
  return {
    version:packet.version,previous:packet.previous,status:packet.status,
    covered:packet.covered,total:packet.total,kind:packet.kind,
    readingRevision:packet.reading.revision,load:packet.reading.load.slice(),
    allocations:structuredClone(packet.allocations),
  };
}

export function handoffPreview(data,id) {
  const job=handoffIdentity(data,id);
  const steps=job.adjustments.map(item=>{
    const base={step:item.step,hour:item.hour,kwh:item.kwh,status:item.status,
      appliedAt:item.appliedAt,operation:item.operation};
    if(item.status!=='pending') return { ...base,fingerprint:item.fingerprint,
      from:{version:item.fromVersion},to:{version:item.toVersion} };
    const simulation=structuredClone(data);
    const packets=performStep(simulation,simulation.handoffs[id],simulation.handoffs[id].adjustments[item.step-1],
      'ZHAO','交接预览模拟',new Date().toISOString());
    const fingerprint=stepFingerprint(packets);
    const byAccount=account=>packets.filter(packet=>packet.account===account).map(planSummary);
    return {
      ...base,fingerprint,
      from:{account:item.from,title:customers[item.from].title,withdraw:byAccount(item.from)[0],reissue:byAccount(item.from)[1]},
      to:{account:item.to,title:customers[item.to].title,withdraw:byAccount(item.to)[0],reissue:byAccount(item.to)[1]},
    };
  });
  return {
    id:job.id,day:job.day,park:job.park,status:job.status,document:job.document,note:job.note,
    from:{account:job.from,title:customers[job.from].title},
    to:{account:job.to,title:customers[job.to].title},
    accounts:job.accounts,steps,fingerprint:job.fingerprint,
  };
}

function hourEvidence(data,job) {
  return job.accounts.map(account=>{
    const reading=readingOf(data,account,job.day);
    const history=data.certificates[account+'/'+job.day]??[];
    return {
      account,title:customers[account].title,
      reading:{revision:reading.revision,document:reading.document,load:reading.load},
      certificates:history.map(packet=>({
        version:packet.version,status:packet.status,covered:packet.covered,
        readingRevision:packet.reading.revision,document:packet.reading.document,
        correction:packet.correction??null,
        hourAllocations:packet.allocations.filter(row=>job.adjustments.some(item=>item.hour===row.hour)),
      })),
    };
  });
}

export function handoffDetail(data,id) {
  const job=handoffIdentity(data,id);
  const pending=job.adjustments.filter(item=>item.status==='pending').length;
  return {
    id:job.id,day:job.day,park:job.park,status:job.status,document:job.document,note:job.note,at:job.at,
    from:{account:job.from,title:customers[job.from].title},
    to:{account:job.to,title:customers[job.to].title},
    accounts:job.accounts,pending,
    adjustments:job.adjustments.map(item=>({...item})),
    evidence:hourEvidence(data,job),
    fingerprint:job.fingerprint,
  };
}

export function listHandoffs(data,day) {
  date(day);
  return Object.values(data.handoffs??{}).filter(job=>job.day===day)
    .sort((a,b)=>a.id.localeCompare(b.id))
    .map(job=>({
      id:job.id,day:job.day,status:job.status,document:job.document,
      from:job.from,to:job.to,park:job.park,
      steps:job.adjustments.length,
      pending:job.adjustments.filter(item=>item.status==='pending').length,
      applied:job.adjustments.filter(item=>item.status==='applied').length,
      fingerprint:job.fingerprint,
    }));
}

export function applyHandoff(data,input,at) {
  const job=handoffIdentity(data,code(input.id,'交接编号'));
  demand(job.status==='open','handoff-closed','该交接事由已办结，不能再办理',409);
  const step=count(input.step,'交接步骤',1,job.adjustments.length);
  const item=job.adjustments[step-1];
  demand(item.status==='pending','handoff-step','该时段已经完成交接，不能重复扣减',409);
  demand(typeof input.fingerprint==='string'&&/^[0-9a-f]{64}$/.test(input.fingerprint),
    'fingerprint','交接核对依据无效',422);
  const expectedFrom=count(input.expectedFrom,'交出方凭证版',1,99999);
  const expectedTo=count(input.expectedTo,'接收方凭证版',1,99999);
  demand(latestIssued(data,item.from,job.day).version===expectedFrom,
    'certificate-moved','交出方已有新的正式凭证，请重新核对',409);
  demand(latestIssued(data,item.to,job.day).version===expectedTo,
    'certificate-moved','接收方已有新的正式凭证，请重新核对',409);
  const simulation=structuredClone(data);
  const expectedPackets=performStep(simulation,simulation.handoffs[job.id],
    simulation.handoffs[job.id].adjustments[step-1],input.actor??'ZHAO',input.note??'交接办理',at);
  const fingerprint=stepFingerprint(expectedPackets);
  demand(fingerprint===input.fingerprint,'plan-moved','交接依据已变，请重新打开事由核对',409);

  const noteText=note(input.note,'交接办理说明');
  const packets=performStep(data,job,item,input.actor,noteText,at);
  item.status='applied';
  item.appliedAt=at;
  item.operation=code(input.operation,'办理编号');
  item.fromVersion=packets.find(packet=>packet.account===item.from&&packet.correction.kind==='reissue').version;
  item.toVersion=packets.find(packet=>packet.account===item.to&&packet.correction.kind==='reissue').version;
  item.fingerprint=fingerprint;
  if(job.adjustments.every(row=>row.status==='applied')) job.status='applied';
  job.fingerprint=jobFingerprint(job);
  return { job: handoffDetail(data,job.id), step: item, packets: packets.map(planSummary),
    correctionKinds };
}
