import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'pg';
import { processJob, type Job, type Store } from './store.js';

const { DATABASE_URL, SECRET_NAMESPACE, SECRET_NAME, ENVIRONMENT_ID } = process.env;
if (!DATABASE_URL || new URL(DATABASE_URL).username !== 'teamclu_app_api_key_writer' ||
    ENVIRONMENT_ID !== '84e6a790-f9ff-47e5-926b-a7c977bd0b37' || SECRET_NAMESPACE !== 'teamclu-dev' ||
    SECRET_NAME !== 'dev-apps-internal-kong-origin-keys') throw Error('Invalid writer scope');
const pool = new Pool({connectionString:DATABASE_URL, max:1, connectionTimeoutMillis:5000, query_timeout:7000});
pool.on('error',()=>console.error('KEY_DB_UNAVAILABLE'));
const path = '/api/v1/namespaces/'+SECRET_NAMESPACE+'/secrets/'+SECRET_NAME;
const sa = '/var/run/secrets/kubernetes.io/serviceaccount/';
const worker = randomUUID();
function access(ops?:unknown[]):Promise<string> {
  return new Promise((resolve,reject)=>{
    const req=request({
      hostname:'kubernetes.default.svc',path,method:ops?'PATCH':'GET',
      ca:readFileSync(sa+'ca.crt'),signal:AbortSignal.timeout(4000),
      headers:{authorization:'Bearer '+readFileSync(sa+'token','utf8').trim(),
        ...(ops && {'content-type':'application/json-patch+json'})},
    },res=>{
      const chunks:Buffer[]=[];
      let bytes=0;
      res.on('error',reject);
      res.on('data',(chunk:Buffer)=>{
        bytes+=chunk.length;
        if(bytes>2*1024*1024) res.destroy(Error('KEY_CAPACITY'));
        else if(!ops) chunks.push(chunk);
      });
      res.on('end',()=>res.statusCode===200?resolve(Buffer.concat(chunks).toString()):reject(Error('KEY_WRITE_FAILED')));
    });
    req.on('error',reject);
    req.end(ops ? JSON.stringify(ops) : undefined);
  });
}
const store:Store={
  read:async()=>JSON.parse(await access()),
  patch:async ops=>{await access(ops);return true;},
};
async function tick() {
  const {rows}=await pool.query('select app_api_writer.app_api_key_claim($1,60) as job',[worker]);
  const job:Job|null=rows[0].job;
  if(!job) return;
  try {
    await processJob(store,ENVIRONMENT_ID!,job,async(pem,thumbprint)=>{
      const result=await pool.query('select app_api_writer.app_api_key_complete($1,$2,$3,$4) as ok',
        [job.jobId,job.lease,pem,thumbprint]);
      return result.rows[0].ok===true;
    });
  } catch(error) {
    const code=error instanceof Error && ['KEY_CONFLICT','KEY_CAPACITY','KEY_UNPROVEN'].includes(error.message)
      ? error.message : 'KEY_WRITE_FAILED';
    console.error(code);
    await pool.query('select app_api_writer.app_api_key_fail($1,$2,$3)',[job.jobId,job.lease,code]);
  }
}
let running=true;
process.once('SIGTERM',()=>{running=false;});
while(running){
  try { await tick(); } catch { console.error('KEY_TASK_UNAVAILABLE'); }
  await sleep(2000);
}
await pool.end();
