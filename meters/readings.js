import { code, count, date, demand, from, customers, note, slots, sum } from './rules.js';

export const key=(account,day)=>account+'/'+day;

// 交接更正只调整凭据：截至当前办理步骤（含）的错归小时，把电量从交出方有效用量移到接收方。
// 已办结步骤的转移和待办但已轮到的步骤都计入有效用量，尚未轮到的时段不参与；原始分时来件始终不变。
export function effectiveLoad(data,account,day,throughStep=Infinity) {
  const reading=readingOf(data,account,day);
  if(!reading) return null;
  const load=reading.load.slice();
  for(const item of openHandoffsFor(data,account,day)) {
    if(item.step>throughStep) continue;
    const direction=item.from===account?-item.kwh:item.kwh;
    load[item.hour]+=direction;
  }
  return load;
}

export function openHandoffsFor(data,account,day) {
  const list=[];
  for(const job of Object.values(data.handoffs??{})) {
    if(job.status!=='open'||job.day!==day||!job.accounts.includes(account)) continue;
    for(const item of job.adjustments) {
      if(item.from===account||item.to===account) list.push(item);
    }
  }
  return list;
}

export function acceptReading(data,input,at) {
  from(customers,input.account,'用电户');
  const reading={
    account:input.account,day:date(input.day),
    revision:count(input.revision,'计量版本',1,9999),
    document:code(input.document,'计量凭据'),
    load:slots(input.load,'计量电量'),
    comment:note(input.comment),
  };
  const id=key(reading.account,reading.day);
  demand(openHandoffsFor(data,reading.account,reading.day).length===0,
    'handoff-open','该服务日有交接更正进行中，先完成或撤回交接再收录计量',409);
  const list=data.readings[id]??[];
  const same=list.find(row=>row.revision===reading.revision);
  if(same) {
    const {at:ignored,...known}=same;
    demand(JSON.stringify(known)===JSON.stringify(reading),'reading-conflict','计量同一版已有不同内容',409);
    return {reading:same,current:list.at(-1).revision,outcome:'duplicate'};
  }
  const other=Object.entries(data.readings).find(([name,list])=>name!==id&&list.some(row=>row.document===reading.document));
  demand(!other,'document-conflict','此计量凭据已用于另一客户或服务日',409);
  const entry={...reading,at};
  list.push(entry);
  list.sort((a,b)=>a.revision-b.revision);
  data.readings[id]=list;
  const current=list.at(-1).revision;
  return {reading:entry,current,outcome:current===entry.revision?'current':'late'};
}

export function readingOf(data,account,day) {
  from(customers,account,'用电户');
  date(day);
  return data.readings[key(account,day)]?.at(-1)??null;
}

export function history(data,account,day) {
  readingOf(data,account,day);
  return (data.readings[key(account,day)]??[]).slice().reverse();
}

export function listReadings(data,day,park) {
  date(day);
  return Object.entries(customers).filter(([id,row])=>!park||row.park===park).map(([id,row])=>{
    const current=readingOf(data,id,day);
    const versions=data.readings[key(id,day)]?.length??0;
    return {account:id,title:row.title,park:row.park,revision:current?.revision??null,
      total:current?sum(current.load):null,document:current?.document??null,versions};
  });
}
