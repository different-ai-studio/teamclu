import { isDeepStrictEqual } from 'node:util';
import { assertUuid, environmentOwnerTags } from './runtime-types.js';
import type { KongPublicationAdmin, ApprovedCaller } from './kong-publisher.js';
import type { KongRouteSpec } from './kong-route-spec.js';
const ORIGIN='http://127.0.0.1:8001';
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
export const KONG_PARENT_DELETE_SCHEMA_PROFILE = 'teamclu-stage-one-kong-3.9.4-cascades-v1';
const SUPPORTED_DELETE_PLUGINS = ['acl','basic-auth','kong-upstream-jwt','request-transformer'];
/** Trusted deployment preflight, not a feature flag or declaration from request JSON.
 * Must verify the pinned dedicated DB schema/migration lineage has no cascade relations
 * beyond the enumerated profile, including tables left by formerly loaded plugins.
 * No production implementation/default attestation is supplied by this library. */
export interface KongParentDeleteSupport {
  assertSupportedSchema(environmentId: string, schemaProfile: typeof KONG_PARENT_DELETE_SCHEMA_PROFILE): Promise<void>;
}
/** Loopback only. Construct INSIDE the supplied external fence so each mutation checks its authority. */
export function createLoopbackKongAdmin(environmentId:string, assertCurrent:()=>Promise<void>, fetcher:typeof fetch=fetch, parentDeleteSupport?:KongParentDeleteSupport, options?: { updatePluginsInPlace: true }):KongPublicationAdmin {
  return createKongAdminAdapter(environmentId, ORIGIN, async (url, init) => {
    try { return await fetcher(url, init); }
    catch { throw Error('Kong Admin transport unavailable'); }
  }, assertCurrent, parentDeleteSupport, options);
}

/** Shared entity policy. Only trusted deployment adapters supply the origin and transport. */
export function createKongAdminAdapter(
  environmentId: string, origin: string, send: (url: string, init: RequestInit) => Promise<Response>,
  assertCurrent: () => Promise<void>, parentDeleteSupport?: KongParentDeleteSupport,
  options?: { updatePluginsInPlace: true },
): KongPublicationAdmin {
  assertUuid(environmentId);
  if(typeof assertCurrent!=='function')throw Error('publication assertion required');
  const tags=environmentOwnerTags(environmentId);
  const owned=(row:Row)=>Array.isArray(row.tags)&&tags.every(t=>row.tags.includes(t))&&!row.tags.some((t:unknown)=>typeof t!=='string'||(t.startsWith('teamclu-app-api-env-')&&!tags.includes(t)));
  const requireOwned=(row:Row)=>{if(!owned(row))throw Error('Kong entity ownership mismatch');};
  const tagSpec=(row:Row)=>{requireOwned(row);if(!isDeepStrictEqual([...row.tags].sort(),[...tags].sort()))throw Error('Kong entity ownership mismatch');};
  function urlFor(path:string):URL {
    const url=new URL(path,origin);
    if(url.origin!==origin||url.username||url.password||url.hash||!url.pathname.startsWith('/'))throw Error('invalid Kong Admin path');
    return url;
  }
  async function request(path:string,init:RequestInit={},allowMissing=false):Promise<Response> {
    const url=urlFor(path);
    if(init.method&&init.method!=='GET')await assertCurrent();
    const response=await send(url.toString(),{...init,redirect:'error',signal:AbortSignal.timeout(10000)});
    if(allowMissing&&response.status===404)return response;
    // Never consume an error body (it can contain credentials or private configuration).
    if(!response.ok||response.redirected) {
      void response.body?.cancel().catch(() => {});
      throw Error(`Kong Admin request rejected (${response.status})`);
    }
    return response;
  }
  async function json(path:string,init?:RequestInit,allowMissing=false):Promise<Row|null> {
    const response=await request(path,init,allowMissing);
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
      if(body.next===undefined||body.next===null)return rows;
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
  async function write(method:string,path:string,body?:unknown): Promise<void> {
    const response = await request(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    void response.body?.cancel().catch(() => {});
  }
  const writeJson=(method:string,path:string,body:unknown)=>json(path,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  async function entity(kind:string,name:string,missing=false):Promise<Row|null> {
    const row=await json(`/${kind}/${segment(name)}`,undefined,missing);
    if(row)requireOwned(row);return row;
  }
  const requireEntity=async(kind:string,name:string)=>{const row=await entity(kind,name);if(!row||typeof row.id!=='string'||!row.id)throw Error('invalid Kong entity');return row;};
  async function assertDeleteCapabilities():Promise<void> {
    if(!parentDeleteSupport||typeof parentDeleteSupport.assertSupportedSchema!=='function')throw Error('Kong parent deletion schema support required');
    await assertCurrent();
    await parentDeleteSupport.assertSupportedSchema(environmentId,KONG_PARENT_DELETE_SCHEMA_PROFILE);
    // Loaded-plugin checks alone cannot prove absence of retained credential/FK tables.
    // The external schema assertion above is required independently of this live check.
    const info=await json('/'),plugins=await json('/plugins/enabled');
    if(info?.version!=='3.9.4'||!Array.isArray(plugins?.enabled_plugins)||!isDeepStrictEqual([...plugins.enabled_plugins].sort(),SUPPORTED_DELETE_PLUGINS))throw Error('unsupported Kong parent deletion capabilities');
  }
  function relation(row:Row,field:string,expectedId?:string):string {
    const reference=row[field];
    if(!object(reference)||Object.keys(reference).length!==1||typeof reference.id!=='string'||!reference.id||(expectedId!==undefined&&reference.id!==expectedId))throw Error('invalid Kong dependent relation');
    return reference.id;
  }
  async function dependentPlugins(kind:string,name:string,parentId:string):Promise<void> {
    const field=kind==='routes'?'route':kind==='services'?'service':'consumer';
    for(const plugin of await collection(`/${kind}/${segment(name)}/plugins`)) {
      relation(plugin,field,parentId);
      if(!SUPPORTED_DELETE_PLUGINS.includes(plugin.name))throw Error('unsupported Kong dependent plugin schema');
      for(const [other,otherKind] of [['route','routes'],['service','services'],['consumer','consumers']]) {
        if(other===field||plugin[other]===undefined||plugin[other]===null)continue;
        const id=relation(plugin,other),linked=await entity(otherKind,id);
        if(!linked||linked.id!==id)throw Error('invalid Kong dependent relation');
      }
    }
  }
  async function remove(kind:string,name:string):Promise<void> {
    const parent=await entity(kind,name,true);if(!parent)return;
    if(typeof parent.id!=='string'||!parent.id)throw Error('invalid Kong parent relation');
    await assertDeleteCapabilities();
    await dependentPlugins(kind,name,parent.id);
    if(kind==='services') {
      for(const route of await collection(`/services/${segment(name)}/routes`)) {
        relation(route,'service',parent.id);
        // Use the enumerated child's immutable ID, not an unchecked route name.
        await dependentPlugins('routes',route.id,route.id);
      }
    } else if(kind==='consumers') {
      for(const childKind of ['basic-auth','acls'])for(const child of await collection(`/consumers/${segment(name)}/${childKind}`))relation(child,'consumer',parent.id);
    }
    // No parent/child mutation occurs until the entire supported cascade graph passes.
    // request() rechecks the external fence immediately before the single parent DELETE.
    await write('DELETE',`/${kind}/${segment(name)}`);
  }
  async function put(kind:string,name:string,spec:Row):Promise<void>{tagSpec(spec);await entity(kind,name,true);await write('PUT',`/${kind}/${segment(name)}`,spec);}
  async function collection(path:string):Promise<Row[]>{const rows=await pages(path);for(const row of rows){requireOwned(row);if(typeof row.id!=='string'||!row.id)throw Error('invalid Kong child entity');}return rows;}
  const receipts=new Map<string,{id:string;username:string;password:string}>();
  const groups=new Map<string,string[]>();
  const checkCaller=(caller:ApprovedCaller)=>{if(caller.environmentId!==environmentId)throw Error('caller environment mismatch');assertUuid(caller.appId);assertUuid(caller.id);if(caller.username!==`app-${caller.id}`)throw Error('caller identity mismatch');};
  return {
    environmentId,
    async listManaged(kind){
      const rows=await pages(`/${kind}?tags=${encodeURIComponent(tags.join(','))}`);
      return rows.map(row=>{requireOwned(row);const name=kind==='consumers'?row.username:row.name;if(typeof name!=='string')throw Error('invalid managed Kong entity');if(kind==='consumers')assertUuid(name);else if(!/^tc-app-api-[a-f0-9]{24}$/.test(name))throw Error('invalid managed Kong entity');return name;});
    },
    deleteRoute:name=>remove('routes',name),deleteService:name=>remove('services',name),deleteConsumer:name=>remove('consumers',name),
    async withdrawRoute(name) {
      if (!/^tc-app-api-[a-f0-9]{24}$/.test(name)) throw Error('invalid managed Kong route');
      const route = await entity('routes', name, true);
      if (!route) return;
      if (route.name !== name || typeof route.id !== 'string' || !route.id) throw Error('invalid Kong route identity');
      if (route.expression === INERT_ROUTE_EXPRESSION) return;
      await write('PATCH', `/routes/${segment(route.id)}`, { expression: INERT_ROUTE_EXPRESSION });
      const readback = await requireEntity('routes', name);
      if (readback.id !== route.id || readback.name !== name || readback.expression !== INERT_ROUTE_EXPRESSION) throw Error('Kong route withdrawal readback failed');
    },
    putService:spec=>put('services',spec.name,spec),
    async replaceServicePlugins(name,plugins){
      const service=await requireEntity('services',name),path=`/services/${segment(name)}/plugins`;
      for(const plugin of plugins){tagSpec(plugin);if(plugin.service.name!==name)throw Error('plugin service mismatch');}
      const old=await collection(path);
      if (options?.updatePluginsInPlace) {
        const byName = new Map<string, Row>();
        for (const row of old) {
          if (!plugins.some(plugin => plugin.name === row.name) || byName.has(row.name) ||
              relation(row, 'service') !== service.id || !inert(row.route) || !inert(row.consumer)) {
            throw Error('unexpected Kong service plugin');
          }
          byName.set(row.name, row);
        }
        for (const plugin of plugins) {
          const existing = byName.get(plugin.name);
          const body = { name: plugin.name, config: plugin.config, enabled: true, protocols: plugin.protocols, tags, service: { id: service.id } };
          if (existing) await write('PATCH', `/plugins/${segment(existing.id)}`, body);
          else await write('POST', path, body);
        }
      } else {
        for(const plugin of old)await write('DELETE',`/plugins/${segment(plugin.id)}`);
        for(const plugin of plugins)await write('POST',path,{name:plugin.name,config:plugin.config,enabled:true,protocols:plugin.protocols,tags,service:{id:service.id}});
      }
    },
    async putConsumer(caller){checkCaller(caller);await put('consumers',caller.appId,{username:caller.appId,tags});},
    async replaceCallerCredential(caller){
      checkCaller(caller);await requireEntity('consumers',caller.appId);
      const path=`/consumers/${segment(caller.appId)}/basic-auth`,old=await collection(path);
      receipts.delete(caller.appId);
      for(const row of old)await write('DELETE',`${path}/${segment(row.id)}`);
      const receipt=await writeJson('POST',path,{username:caller.username,password:caller.password,tags});
      // Kong hashes Basic passwords. Compare the opaque creation receipt to independent readback,
      // never hash/reimplement Kong passwords or pretend GET returns the original plaintext.
      if(!receipt||typeof receipt.id!=='string'||receipt.username!==caller.username||typeof receipt.password!=='string'||!receipt.password)throw Error('Kong credential receipt unavailable');
      requireOwned(receipt);receipts.set(caller.appId,{id:receipt.id,username:receipt.username,password:receipt.password});
    },
    async replaceCallerGroups(appId,replacement){
      assertUuid(appId);if(!isDeepStrictEqual(replacement,[`app-${appId}`]))throw Error('invalid caller ACL');
      await requireEntity('consumers',appId);const path=`/consumers/${segment(appId)}/acls`,old=await collection(path);groups.delete(appId);
      for(const row of old)await write('DELETE',`${path}/${segment(row.id)}`);
      await write('POST',path,{group:replacement[0],tags});groups.set(appId,[...replacement]);
    },
    async putRoute(spec){
      const service=await requireEntity('services',spec.service.name);
      await put('routes',spec.name,{...spec,service:{id:service.id}});
    },
    async readService(spec){
      const row=await requireEntity('services',spec.service.name),url=new URL(spec.service.url);
      if(row.url!==undefined?row.url!==spec.service.url:row.protocol!=='https'||row.host!==url.hostname||row.port!==443||!([null,undefined,'/'].includes(row.path)))return false;
      if(row.tls_verify!==true||row.tls_verify_depth!==spec.service.tls_verify_depth||!inert(row.client_certificate)||!inert(row.ca_certificates))return false;
      const actual=await collection(`/services/${segment(spec.service.name)}/plugins`);
      if(actual.length!==spec.plugins.length)return false;
      for(const desired of spec.plugins){
        const found=actual.filter(p=>p.name===desired.name);
        if(found.length!==1)return false;const plugin=found[0];
        if(plugin.enabled!==true||!isDeepStrictEqual(plugin.protocols,['http'])||plugin.service?.id!==row.id||!inert(plugin.route)||!inert(plugin.consumer)||!matchesConfig(plugin.config,desired.config))return false;
      }
      return true;
    },
    async readCaller(caller){
      checkCaller(caller);const row=await requireEntity('consumers',caller.appId);
      if(row.username!==caller.appId || (await pages(`/consumers/${segment(caller.appId)}/plugins`)).length!==0)return false;
      const path=`/consumers/${segment(caller.appId)}`,credentials=await collection(`${path}/basic-auth`),acl=await collection(`${path}/acls`),receipt=receipts.get(caller.appId);
      if(!receipt||credentials.length!==1||!isDeepStrictEqual({id:credentials[0].id,username:credentials[0].username,password:credentials[0].password},receipt))return false;
      return isDeepStrictEqual(acl.map(r=>r.group).sort(),groups.get(caller.appId))&&isDeepStrictEqual(groups.get(caller.appId),[`app-${caller.appId}`]);
    },
    async readRoute(spec){
      const row=await requireEntity('routes',spec.name),service=await requireEntity('services',spec.service.name);
      if((await pages(`/routes/${segment(spec.name)}/plugins`)).length!==0)return false;
      return row.name===spec.name&&row.expression===spec.expression&&row.priority===spec.priority&&row.strip_path===false&&row.preserve_host===false&&isDeepStrictEqual(row.protocols,['http'])&&row.service?.id===service.id&&['hosts','methods','paths','headers','snis'].every(key=>inert(row[key]));
    },
  };
}
