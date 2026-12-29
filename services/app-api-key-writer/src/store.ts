import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';

export interface Secret {
  metadata: {resourceVersion:string, annotations?:Record<string,string>};
  data?: Record<string,string>;
}
export interface Store {
  read(): Promise<Secret>;
  patch(ops:unknown[]): Promise<boolean>;
}
export interface Job {
  environmentId:string; appId:string; reservationId:string; revision:number; jobId:string; lease:string;
}
export interface ScopedJob extends Omit<Job,'environmentId'> {
  version:2; gatewayEnvironmentId:string; teamId:string; appEnvironmentId:string;
  role:'provider'; generation:string; keyId:string;
}
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function isUuid(value:unknown) {
  return typeof value==='string' && uuid.test(value);
}
function keyTarget(job:Job|ScopedJob,queue:1|2) {
  if(job.revision !== 1 || ![job.appId,job.jobId,job.lease,job.reservationId].every(isUuid))
    throw Error('KEY_UNPROVEN');
  // The trusted queue selects the protocol. Reject mixed payloads before any Secret access.
  if(queue===1 && 'environmentId' in job && Object.keys(job).length===6 && isUuid(job.environmentId))
    return {gateway:job.environmentId,name:job.appId+'-v1',suffix:job.appId};
  if(queue===2 && 'version' in job && job.version===2 && Object.keys(job).length===12 &&
     job.role==='provider' && [job.gatewayEnvironmentId,job.teamId,job.appEnvironmentId].every(isUuid) &&
     typeof job.generation==='string' && /^(0|[1-9][0-9]{0,18})$/.test(job.generation) &&
     BigInt(job.generation)<=9223372036854775807n &&
     typeof job.keyId==='string' && job.keyId.startsWith('v2-') && isUuid(job.keyId.slice(3)))
    return {gateway:job.gatewayEnvironmentId,name:job.keyId,suffix:job.keyId};
  throw Error('KEY_UNPROVEN');
}
function describe(key: KeyObject) {
  if(key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength !== 3072) throw Error('KEY_CONFLICT');
  const {e,n} = key.export({format:'jwk'});
  const thumbprint = createHash('sha256').update(JSON.stringify({e,kty:'RSA',n})).digest('base64url');
  return {publicKeyPem:key.export({type:'spki',format:'pem'}).toString(),thumbprint};
}

function verifyPair(pem:string|undefined,proof:string|undefined,reservationId:string) {
  try {
    if(!pem) throw Error();
    const raw = Buffer.from(pem,'base64');
    const key = createPrivateKey(raw);
    if(key.export({format:'pem',type:'pkcs8'})!==raw.toString()) throw Error();
    const result = describe(createPublicKey(key));
    if(proof !== reservationId+':'+result.thumbprint) throw Error();
    return result;
  } catch { throw Error('KEY_CONFLICT'); }
}

export async function ensureKey(store:Store,job:Job) {
  return appendKey(store,keyTarget(job,1),job.reservationId);
}
async function appendKey(store:Store,{name,suffix}:ReturnType<typeof keyTarget>,reservationId:string,canAppend?:()=>Promise<boolean>) {
  const annotation = 'teamclu.ai/reservation-'+suffix;
  let candidate: {value:string; proof:string} | undefined;
  for(let attempt=0;attempt<5;attempt++){
    const secret = await store.read();
    const {annotations,resourceVersion} = secret.metadata;
    const pem = secret.data?.[name], proof = annotations?.[annotation];
    if(pem !== undefined || proof !== undefined){
      return verifyPair(pem,proof,reservationId);
    }
    if(!resourceVersion) throw Error('KEY_UNPROVEN');
    if(Buffer.byteLength(JSON.stringify(annotations ?? {}))+512 > 256*1024 ||
       Buffer.byteLength(JSON.stringify(secret))+4096 > 1024*1024 ||
       Object.values(secret.data ?? {}).reduce((n,v)=>n+Buffer.byteLength(v,'base64'),0)+3072 > 768*1024)
      throw Error('KEY_CAPACITY');
    if(!candidate){
      const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:3072});
      const value=Buffer.from(privateKey.export({format:'pem',type:'pkcs8'})).toString('base64');
      candidate={value,proof:reservationId+':'+describe(publicKey).thumbprint};
    }
    const {value,proof:marker}=candidate;
    if(canAppend && !await canAppend()) throw Error('KEY_UNPROVEN');
    // A timed-out PATCH may already have succeeded. Always read back before retrying.
    await store.patch([
      {op:'test',path:'/metadata/resourceVersion',value:resourceVersion},
      secret.data ? {op:'add',path:'/data/'+name,value} : {op:'add',path:'/data',value:{[name]:value}},
      annotations ? {op:'add',path:'/metadata/annotations/'+annotation.replace('/','~1'),value:marker}
        : {op:'add',path:'/metadata/annotations',value:{[annotation]:marker}},
    ]).catch(()=>false);
  }
  throw Error('KEY_WRITE_FAILED');
}
export async function processJob(store:Store,environmentId:string,job:Job|ScopedJob,
  complete:(pem:string,thumbprint:string)=>Promise<boolean>,queue:1|2=1,canAppend?:()=>Promise<boolean>) {
  const target=keyTarget(job,queue);
  if(target.gateway!==environmentId || (queue===2 && !canAppend)) throw Error('KEY_UNPROVEN');
  const result=await appendKey(store,target,job.reservationId,canAppend);
  if(!await complete(result.publicKeyPem,result.thumbprint)) throw Error('KEY_UNPROVEN');
}

interface Withdrawal {
  version:2; gatewayEnvironmentId:string; operationId:string; requestId:string;
  jobId:string; lease:string; reservationId:string; keyId:string; thumbprint:string|null;
}
type Query = (sql:string,params:string[])=>Promise<{job?:Job|ScopedJob|Withdrawal|null;ok?:boolean}>;
const writer='app_api_writer.app_api_scoped_key_';
async function withdraw(store:Store,gateway:string,worker:string,query:Query) {
  const {job}=await query('select '+writer+'withdraw_claim($1,60) as job',[worker]);
  if(!job) return;
  if(!('operationId' in job) || Object.keys(job).length!==9 || job.version!==2 ||
    job.gatewayEnvironmentId!==gateway || ![gateway,job.jobId,job.lease,job.operationId,job.requestId,job.reservationId].every(isUuid) ||
    typeof job.keyId!=='string' || !job.keyId.startsWith('v2-') || !isUuid(job.keyId.slice(3)) ||
    !(job.thumbprint===null || (typeof job.thumbprint==='string' && /^[A-Za-z0-9_-]{43}$/.test(job.thumbprint))))
    throw Error('KEY_UNPROVEN');
  const {jobId,lease,operationId,requestId,reservationId,keyId,thumbprint}=job;
  const args=[jobId,lease,operationId,requestId,reservationId,keyId];
  const marker='teamclu.ai/reservation-'+keyId;
  const fence='teamclu.ai/scoped-withdrawal-fence';
  let observed=thumbprint;
  for(let attempt=0;attempt<5;attempt++){
    const secret=await store.read();
    const {annotations,resourceVersion}=secret.metadata;
    if(!resourceVersion) throw Error('KEY_UNPROVEN');
    const pem=secret.data?.[keyId], proof=annotations?.[marker];
    const present=pem!==undefined || proof!==undefined;
    const token=randomUUID();
    const ops:unknown[]=[{op:'test',path:'/metadata/resourceVersion',value:resourceVersion}];
    if(present){
      const actual=verifyPair(pem,proof,reservationId).thumbprint;
      if(observed!==null && observed!==actual) throw Error('KEY_CONFLICT');
      observed=actual;
      ops.push({op:'remove',path:'/data/'+keyId},
        {op:'remove',path:'/metadata/annotations/'+marker.replace('/','~1')});
    } else {
      // An append checked before suspension may still be in flight. Advance
      // the RV even on absence, invalidating every such conditional PATCH.
      ops.push(annotations ? {op:'add',path:'/metadata/annotations/'+fence.replace('/','~1'),value:token}
        : {op:'add',path:'/metadata/annotations',value:{[fence]:token}});
    }
    const check=await query('select '+writer+'can_withdraw($1,$2,$3,$4,$5,$6,nullif($7,\'\')) as ok',
      [...args,thumbprint??'']);
    if(check.ok!==true) throw Error('KEY_UNPROVEN');
    await store.patch(ops).catch(()=>false);
    const after=await store.read();
    const rv=after.metadata.resourceVersion;
    if(!rv || rv===resourceVersion || after.data?.[keyId]!==undefined ||
      after.metadata.annotations?.[marker]!==undefined || (!present && after.metadata.annotations?.[fence]!==token)) continue;
    const done=await query('select '+writer+'withdraw_complete($1,$2,$3,$4,$5,$6,nullif($7,\'\'),$8) as ok',
      [...args,observed??'',rv]);
    if(done.ok!==true) throw Error('KEY_UNPROVEN');
    return;
  }
  throw Error('KEY_WRITE_FAILED');
}
export async function pollQueues(store:Store,environmentId:string,worker:string,scopedFlag:string|undefined,
  query:Query,log:(code:string)=>void,withdrawalFlag?:string) {
  if(withdrawalFlag==='true'){
    try { await withdraw(store,environmentId,worker,query); }
    catch { log('KEY_WITHDRAWAL_FAILED'); }
  }
  for(const queue of [1,2] as const) {
    if(queue===2 && scopedFlag!=='true') continue;
    const prefix=queue===1?'app_api_writer.app_api_key':'app_api_writer.app_api_scoped_key';
    try {
      const {job}=await query('select '+prefix+'_claim($1,60) as job',[worker]);
      if(!job) continue;
      const {jobId,lease}=job;
      try {
        if('operationId' in job) throw Error('KEY_UNPROVEN');
        await processJob(store,environmentId,job,async(pem,thumbprint)=>{
          const result=await query('select '+prefix+'_complete($1,$2,$3,$4) as ok',[jobId,lease,pem,thumbprint]);
          return result.ok===true;
        },queue,queue===2 ? async()=>
          (await query('select '+writer+'can_append($1,$2) as ok',[jobId,lease])).ok===true : undefined);
      } catch(error) {
        const code=error instanceof Error && ['KEY_CONFLICT','KEY_CAPACITY','KEY_UNPROVEN'].includes(error.message)
          ? error.message : 'KEY_WRITE_FAILED';
        log(code);
        if(isUuid(jobId) && isUuid(lease))
          await query('select '+prefix+'_fail($1,$2,$3) as ok',[jobId,lease,code]);
      }
    } catch { log('KEY_TASK_UNAVAILABLE'); }
  }
}
