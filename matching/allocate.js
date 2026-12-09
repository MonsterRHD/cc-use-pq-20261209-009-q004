import { createHash } from 'node:crypto';
import { customers,date,demand,from,kinds,sum } from '../meters/rules.js';
import { effectiveLoad, readingOf } from '../meters/readings.js';
import { availability } from './purchase.js';

export function currentPlan(data,account,day,kind=null,throughStep=Infinity) {
  const customer=from(customers,account,'用电户');
  date(day);
  if(kind!==null) from(kinds,kind,'电源类别');
  const reading=readingOf(data,account,day);
  demand(reading,'reading-missing','该客户当日计量尚未收录',409);
  const load=effectiveLoad(data,account,day,throughStep);
  const adjustments=(data.handoffs??{});
  const lots=availability(data,customer.park,day,account).filter(row=>!kind||row.kind===kind);
  const allocations=[];
  const hours=load.map((loadAtHour,hour)=>{
    let balance=loadAtHour;
    const used=[];
    for(const lot of lots) {
      if(!balance) break;
      const kwh=Math.min(balance,lot.remain[hour]);
      if(!kwh) continue;
      const portion={lot:lot.id,kind:lot.kind,hour,kwh};
      allocations.push(portion);
      used.push(portion);
      balance-=kwh;
    }
    return {hour,load:loadAtHour,covered:loadAtHour-balance,unmatched:balance,used};
  });
  const covered=sum(hours.map(row=>row.covered));
  const total=sum(load);
  const certificateVersion=(data.certificates[account+'/'+day]??[]).length;
  const handoffAdjustments=[];
  for(const job of Object.values(adjustments)) {
    if(job.day!==day||!job.accounts.includes(account)) continue;
    for(const item of job.adjustments) {
      if(item.from!==account&&item.to!==account) continue;
      handoffAdjustments.push({handoff:job.id,step:item.step,hour:item.hour,
        kwh:item.from===account?-item.kwh:item.kwh,status:item.status});
    }
  }
  const fingerprint=createHash('sha256').update(JSON.stringify({
    account,day,kind,revision:reading.revision,document:reading.document,certificateVersion,
    effectiveLoad:load,allocations,
  })).digest('hex');
  return {account,day,park:customer.park,kind,reading,hours,allocations,covered,total,unmatched:total-covered,
    certificateVersion,fingerprint,effectiveLoad:load,adjustments:handoffAdjustments};
}
