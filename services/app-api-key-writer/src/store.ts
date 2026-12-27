import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';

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
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function validate(job: Job) {
  if(job.revision !== 1 || ![job.appId,job.environmentId,job.jobId,job.lease,job.reservationId]
    .every(value=>typeof value==='string' && uuid.test(value))) throw Error('KEY_UNPROVEN');
}
function describe(key: KeyObject) {
  if(key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength !== 3072) throw Error('KEY_CONFLICT');
  const {e,n} = key.export({format:'jwk'});
  const thumbprint = createHash('sha256').update(JSON.stringify({e,kty:'RSA',n})).digest('base64url');
  return {publicKeyPem:key.export({type:'spki',format:'pem'}).toString(),thumbprint};
}

export async function ensureKey(store:Store,job:Job) {
  validate(job);
  const name = job.appId+'-v1';
  const annotation = 'teamclu.ai/reservation-'+job.appId;
  let candidate: {value:string; proof:string} | undefined;
  for(let attempt=0;attempt<5;attempt++){
    const secret = await store.read();
    const {annotations,resourceVersion} = secret.metadata;
    const pem = secret.data?.[name], proof = annotations?.[annotation];
    if(pem !== undefined || proof !== undefined){
      try {
        if(!pem) throw Error();
        const raw = Buffer.from(pem,'base64');
        const key = createPrivateKey(raw);
        if(key.export({format:'pem',type:'pkcs8'})!==raw.toString()) throw Error();
        const result = describe(createPublicKey(key));
        if(proof !== job.reservationId+':'+result.thumbprint) throw Error();
        return result;
      } catch { throw Error('KEY_CONFLICT'); }
    }
    if(!resourceVersion) throw Error('KEY_UNPROVEN');
    if(Buffer.byteLength(JSON.stringify(annotations ?? {}))+512 > 256*1024 ||
       Buffer.byteLength(JSON.stringify(secret))+4096 > 1024*1024 ||
       Object.values(secret.data ?? {}).reduce((n,v)=>n+Buffer.byteLength(v,'base64'),0)+3072 > 768*1024)
      throw Error('KEY_CAPACITY');
    if(!candidate){
      const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:3072});
      const value=Buffer.from(privateKey.export({format:'pem',type:'pkcs8'})).toString('base64');
      candidate={value,proof:job.reservationId+':'+describe(publicKey).thumbprint};
    }
    const {value,proof:marker}=candidate;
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
export async function processJob(store:Store,environmentId:string,job:Job,
  complete:(pem:string,thumbprint:string)=>Promise<boolean>) {
  if(job.environmentId!==environmentId) throw Error('KEY_UNPROVEN');
  const result=await ensureKey(store,job);
  if(!await complete(result.publicKeyPem,result.thumbprint)) throw Error('KEY_UNPROVEN');
}
