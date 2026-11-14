'use strict';
const {createHmac,createHash,timingSafeEqual}=require('node:crypto');
function validLeadRef(value, env=process.env, now=Date.now()) {
 const token=String(value||''); const m=token.match(/^(OR[A-Z0-9]{3,24})\.(\d{10})\.([a-f0-9]{32})$/);
 const secret=env.ORIENTATION_ATTRIBUTION_KEY;
 if(!m||!secret||Number(m[2])*1000<=now||Number(m[2])*1000>now+91*86400000)return '';
 const sig=createHmac('sha256',secret).update('lead-handoff-v1:'+m[1]+'.'+m[2]).digest('hex').slice(0,32);
 return timingSafeEqual(Buffer.from(sig),Buffer.from(m[3]))?token:'';
}
function attributionMetadata(body,env=process.env){const ref=validLeadRef(body?.lead_ref,env);return ref?{orientation_lead_ref:ref,orientation_source:'whatsapp_coaching'}:{}}
async function rememberPaidReferral(store,data,env=process.env){
 if(!env.ORIENTATION_ATTRIBUTION_KEY||data.paid!==true||!data.coaching||Number(data.amount_cents)<=0)return {status:'not_attributed'};
 const ref=validLeadRef(data.lead_ref,env);const email=String(data.customer_email||'').trim().toLowerCase();
 const emailHash=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)?createHash('sha256').update(email).digest('hex'):'';
 if(!ref&&!emailHash)return {status:'not_attributed'};
 if(typeof store.setJson!=='function')throw Error('Attribution store unavailable');
 const record={...(ref?{lead_ref:ref}:{}),...(emailHash?{email_hash:emailHash}:{}),order_id:String(data.order_id),provider:data.provider,amount_cents:data.amount_cents,paid:true,coaching:true,paid_at:data.paid_at};
 for(const key of [ref?'orientation_paid:'+ref.split('.')[0]:'',emailHash?'orientation_identity_paid:'+emailHash:''].filter(Boolean)){
  const old=typeof store.getJson==='function'?await store.getJson({key}):null;
  if(!old||old.order_id!==record.order_id)await store.setJson({key,value:record,ttlMs:180*86400000});
 }
 return {status:ref?'stored':'identity_stored_not_source_attributed'};
}

module.exports={validLeadRef,attributionMetadata,rememberPaidReferral};
