import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertUuid, scopedSigningKey, environmentOwnerTags } from './runtime-types.js';
import { consumerName, consumerGroup, type KongPublicationAdmin, type ApprovedCaller } from './kong-publication.js';
import { SCOPED_PREFIX, SCOPED_TAG } from './kong-route-spec.js';
const INERT_ROUTE_EXPRESSION = 'http.method == "GET" && http.method == "POST"';
export const ADMIN_BODY_LIMIT = 4 * 1024 * 1024;
const segment=(value:string)=>encodeURIComponent(value);
type Row=Record<string,any>;
const object=(value:unknown):value is Row=>!!value&&typeof value==='object'&&!Array.isArray(value);
const inert=(value:unknown):boolean=>value===undefined||value===null||value===false||(Array.isArray(value)&&value.length===0)||(object(value)&&Object.values(value).every(inert));
/** Unknown nonempty plugin config fails closed rather than silently accepting a new permission switch. */
function matchesConfig(actual: unknown, desired: unknown): boolean {
  if(Array.isArray(desired))return isDeepStrictEqual(actual,desired);
  if(!object(desired))return isDeepStrictEqual(actual,desired);
  if(!object(actual))return false;
  return Object.entries(desired).every(([key,value])=>matchesConfig(actual[key],value)) && Object.entries(actual).every(([key,value])=>key in desired||inert(value));
}
/** Shared entity policy. Only trusted deployment adapters supply the origin and transport. */
export function createKongAdminAdapter(
  environmentId: string, origin: string, send: (url: string, init: RequestInit) => Promise<Response>,
): KongPublicationAdmin {
  assertUuid(environmentId);
  const tags=environmentOwnerTags(environmentId);
  const owned=(row:Row)=>Array.isArray(row.tags)&&tags.every(t=>row.tags.includes(t))&&!row.tags.some((t:unknown)=>typeof t!=='string'||(t.startsWith('teamclu-app-api-env-')&&!tags.includes(t)));
  const requireOwned=(row:Row)=>{if(!owned(row))throw Error('Kong entity ownership mismatch');};
  const requireVersion=(row:Row,scoped:boolean)=>{
    requireOwned(row);
    const versions=row.tags.filter((t:string)=>t.startsWith('teamclu-app-api-v'));
    if(!isDeepStrictEqual(versions,scoped?[SCOPED_TAG]:[]))throw Error('Kong entity version ownership mismatch');
  };
  const managedName=/^tc-app-api-(?:[a-f0-9]{24}|v2-[a-f0-9]{32})$/;
  function urlFor(path:string):URL {
    const url=new URL(path,origin);
    if(url.origin!==origin||url.username||url.password||url.hash||!url.pathname.startsWith('/'))throw Error('invalid Kong Admin path');
    return url;
  }
  async function request(path:string,allowMissing=false):Promise<Response> {
    const url=urlFor(path);
    const response=await send(url.toString(),{method:'GET',redirect:'error',signal:AbortSignal.timeout(10000)});
    if(allowMissing&&response.status===404)return response;
    // Never consume an error body (it can contain credentials or private configuration).
    if(!response.ok||response.redirected) {
      void response.body?.cancel().catch(() => {});
      throw Error(`Kong Admin request rejected (${response.status})`);
    }
    return response;
  }
  async function json(path:string,allowMissing=false):Promise<Row|null> {
    const response=await request(path,allowMissing);
    if (allowMissing && response.status === 404) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const reader = response.body?.getReader();
    if (!reader) throw Error('invalid Kong Admin response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      if (Number(response.headers.get('content-length')) > ADMIN_BODY_LIMIT) throw Error();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > ADMIN_BODY_LIMIT) throw Error();
        chunks.push(value);
      }
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
      if (!object(value)) throw Error();
      return value;
    } catch { throw Error('invalid Kong Admin response'); }
    finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  async function pages(path:string):Promise<Row[]> {
    const initial=urlFor(path),seen=new Set<string>(),rows:Row[]=[];
    for(let page=0;page<100;page++) {
      const url=urlFor(path);
      if(seen.has(url.toString()))throw Error('invalid Kong pagination URL');seen.add(url.toString());
      const body=await json(url.toString());
      if(!Array.isArray(body?.data)||!body.data.every(object))throw Error('invalid Kong Admin page');rows.push(...body.data);
      if(body.next===undefined||body.next===null){
        if(body.offset!=null)throw Error('incomplete Kong pagination');
        return rows;
      }
      if(typeof body.next!=='string'||!body.next)throw Error('invalid Kong pagination URL');
      let next:URL;try{next=urlFor(body.next);}catch{throw Error('invalid Kong pagination URL');}
      const params = [...next.searchParams];
      if (next.pathname !== initial.pathname ||
          new Set(next.searchParams.keys()).size !== params.length ||
          [...initial.searchParams].some(([key, value]) => key !== 'offset' && next.searchParams.get(key) !== value) ||
          params.some(([key]) => key !== 'offset' && !initial.searchParams.has(key))) {
        throw Error('invalid Kong pagination URL');
      }
      path=next.toString();
    }
    throw Error('Kong pagination limit exceeded');
  }
  async function entity(kind:string,name:string,missing=false):Promise<Row|null> {
    const row=await json(`/${kind}/${segment(name)}`,missing);
    if(row) {
      requireOwned(row);
      if(kind!=='consumers')requireVersion(row,name.startsWith(SCOPED_PREFIX));
      if((kind==='consumers'?row.username:row.name)!==name)throw Error('Kong entity identity mismatch');
    }
    return row;
  }
  const requireEntity=async(kind:string,name:string)=>{const row=await entity(kind,name);if(!row||typeof row.id!=='string'||!row.id)throw Error('invalid Kong entity');return row;};
  function relation(row:Row,field:string):string {
    const reference=row[field];
    if(!object(reference)||Object.keys(reference).length!==1||typeof reference.id!=='string'||!reference.id)throw Error('invalid Kong dependent relation');
    return reference.id;
  }
  async function collection(path:string):Promise<Row[]>{const rows=await pages(path);for(const row of rows){requireOwned(row);if(typeof row.id!=='string'||!row.id)throw Error('invalid Kong child entity');}return rows;}
  // The ACL tag persists proof of the opaque Kong creation receipt across controller restarts.
  function receiptTag(caller: ApprovedCaller, credential: Row) {
    return 'tc-receipt-' + createHmac('sha256',caller.password).update(JSON.stringify([
      environmentId,caller.teamId,caller.appId,caller.credentialRevision,caller.username,
      credential.id,credential.password,
      ...(caller.binding?[caller.binding.appEnvironmentId,caller.binding.secretId,caller.binding.reservationId]:[]),
    ])).digest('hex');
  }
  const checkCaller=(caller:ApprovedCaller)=>{
    if(caller.environmentId!==environmentId || caller.credentialRevision!==1)throw Error('caller environment mismatch');
    assertUuid(caller.appId);assertUuid(caller.id);
    const b=caller.binding;
    if(b) {
      assertUuid(b.appEnvironmentId);assertUuid(b.secretId);
      if(b.role!=='caller'||b.gatewayEnvironmentId!==environmentId||b.teamId!==caller.teamId||
        b.appId!==caller.appId||b.reservationId!==caller.id||b.revision!==caller.credentialRevision||
        caller.username!==caller.id)throw Error('scoped caller identity mismatch');
    } else if(caller.username!==`app-${caller.id}`)throw Error('caller identity mismatch');
    return consumerName(caller);
  };
  return {
    environmentId,
    async verifyInventory(specs,callers,opened){
      const expected=new Map(specs.map(spec=>[spec.route.name,spec.route.expression]));
      const seen=new Set<string>();
      for(const row of await pages('/routes')){
        if(row.expression===INERT_ROUTE_EXPRESSION)continue;
        // A shared gateway may have unrelated routes. An unowned overlapping
        // expression or a broad match cannot be proven safe, so fail closed.
        if(!owned(row)){
          const exact=/^http\.host == "([a-z0-9.-]+)" && http\.method == "[A-Z]+" && http\.path == "[a-zA-Z0-9_~./-]+"$/.exec(row.expression);
          if(!exact || [...expected.values()].some(e=>e.startsWith('http.host == "'+exact[1]+'"')))
            throw Error('conflicting Kong route ownership');
          continue;
        }
        if(!expected.has(row.name)||expected.get(row.name)!==row.expression||seen.has(row.name))
          throw Error('unexpected active Kong route');
        requireVersion(row,row.name.startsWith(SCOPED_PREFIX));
        seen.add(row.name);
      }
      if(opened&&seen.size!==expected.size)throw Error('missing active Kong route');
      const groups=new Map<string,string>();
      for(const caller of callers){
        const row=await requireEntity('consumers',checkCaller(caller));
        requireVersion(row,!!caller.binding);
        groups.set(consumerGroup(caller),row.id);
      }
      if(new Set(groups.values()).size!==groups.size)throw Error('duplicate Kong consumer');
      const callersByGroup=new Set(groups.keys());
      for(const row of await pages('/acls')){
        if(typeof row.group!=='string')throw Error('invalid Kong ACL');
        if(!callersByGroup.has(row.group))continue;
        requireVersion(row,row.group.startsWith('env-'));
        if(!groups.has(row.group)||relation(row,'consumer')!==groups.get(row.group))throw Error('unexpected Kong ACL');
        groups.delete(row.group);
      }
      if(groups.size)throw Error('missing Kong ACL');
    },
    async listManaged(kind){
      const rows=await pages(`/${kind}?tags=${encodeURIComponent(tags.join(','))}`);
      return rows.map(row=>{requireOwned(row);const name=kind==='consumers'?row.username:row.name;if(typeof name!=='string')throw Error('invalid managed Kong entity');if(kind==='consumers')assertUuid(name);else {
        if(!managedName.test(name))throw Error('invalid managed Kong entity');
        requireVersion(row,name.startsWith(SCOPED_PREFIX));
      }return name;});
    },
    async checkScopedWithdrawal(binding) {
      const {reservationId:id,role,keyId}=binding;
      const group='env-'+id, caller=role==='caller';
      const blocked=()=>Error('unresolved Kong withdrawal dependency');
      const plugins=await pages('/plugins');
      for (const plugin of plugins) {
        const config=plugin.config;
        if (plugin.name==='acl' && caller) {
          if (!object(config) || !Array.isArray(config.allow??config.deny)) throw blocked();
          if (!config.allow?.includes(group) && !config.deny?.includes(group)) continue;
        } else if (plugin.name==='kong-upstream-jwt') {
          if (!object(config) || typeof config.key_id!=='string' || typeof config.private_key_location!=='string')
            throw blocked();
          if (config.version===2 && scopedSigningKey(config.key_id).privateKeyPath!==config.private_key_location)
            throw blocked();
          if (caller) {
            if (config.version!==2 && config.callers==null) continue;
            if (!Array.isArray(config.callers) || !config.callers.every(object)) throw blocked();
            if (!config.callers.some(c=>c.reservation_id===id)) continue;
          } else {
            const path=scopedSigningKey(keyId!).privateKeyPath;
            if (config.key_id!==keyId && config.private_key_location!==path) continue;
          }
        } else continue;
        // Any remaining reference prevents a withdrawal acknowledgement.
        throw blocked();
      }
      if (!caller) return;
      if (await entity('consumers', id, true) ||
          (await pages('/consumers')).some(row => row.username === id || row.id === id) ||
          (await pages('/basic-auths')).some(row => row.username === id) ||
          (await pages('/acls')).some(row => row.group === group)) throw blocked();
    },
    async readService(spec){
      const row=await requireEntity('services',spec.service.name),url=new URL(spec.service.url);
      const scoped=spec.service.name.startsWith(SCOPED_PREFIX);
      if(row.enabled===false || (scoped&&row.enabled!==true))return false;
      if(row.url!==undefined?row.url!==spec.service.url:row.protocol!=='https'||row.host!==url.hostname||row.port!==443||!([null,undefined,'/'].includes(row.path)))return false;
      if(row.tls_verify!==true||row.tls_verify_depth!==spec.service.tls_verify_depth||!inert(row.client_certificate)||!inert(row.ca_certificates))return false;
      const actual=await collection(`/services/${segment(spec.service.name)}/plugins`);
      if(actual.length!==spec.plugins.length)return false;
      for(const desired of spec.plugins){
        const found=actual.filter(p=>p.name===desired.name);
        if(found.length!==1)return false;const plugin=found[0];
        requireVersion(plugin,scoped);
        if(plugin.enabled!==true||!isDeepStrictEqual(plugin.protocols,['http'])||plugin.service?.id!==row.id||!inert(plugin.route)||!inert(plugin.consumer)||!matchesConfig(plugin.config,desired.config))return false;
      }
      return true;
    },
    async readCaller(caller){
      const name=checkCaller(caller),row=await requireEntity('consumers',name);
      requireVersion(row,!!caller.binding);
      const path=`/consumers/${segment(name)}`;
      if((await pages(path+'/plugins')).length!==0)return false;
      const credentials=await collection(path+'/basic-auth'),acl=await collection(path+'/acls');
      if (credentials.length !== 1 || credentials[0].username !== caller.username ||
          typeof credentials[0].password !== 'string' || !credentials[0].password ||
          acl.length !== 1 || acl[0].group !== consumerGroup(caller)) return false;
      for(const child of [credentials[0],acl[0]]) {
        requireVersion(child,!!caller.binding);
        if(relation(child,'consumer')!==row.id)return false;
      }
      const tag = receiptTag(caller, credentials[0]);
      return isDeepStrictEqual(acl[0].tags.filter((t:string)=>t.startsWith('tc-receipt-')), [tag]);
    },
    async readRoute(spec){
      const row=await requireEntity('routes',spec.name),service=await requireEntity('services',spec.service.name);
      if((await pages(`/routes/${segment(spec.name)}/plugins`)).length!==0)return false;
      return row.name===spec.name&&row.expression===spec.expression&&row.priority===spec.priority&&row.strip_path===false&&row.preserve_host===false&&isDeepStrictEqual(row.protocols,['http'])&&row.service?.id===service.id&&['hosts','methods','paths','headers','snis'].every(key=>inert(row[key]));
    },
  };
}
