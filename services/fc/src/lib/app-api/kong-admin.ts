import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertUuid, scopedSigningKey, environmentOwnerTags } from './runtime-types.js';
import { consumerName, consumerGroup, type KongPublicationAdmin, type ApprovedCaller } from './kong-publication.js';
import { SCOPED_PREFIX, SCOPED_TAG, type KongRouteSpec } from './kong-route-spec.js';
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
  assertCurrent: () => Promise<void>,
): KongPublicationAdmin {
  assertUuid(environmentId);
  if(typeof assertCurrent!=='function')throw Error('publication assertion required');
  const tags=environmentOwnerTags(environmentId);
  const owned=(row:Row)=>Array.isArray(row.tags)&&tags.every(t=>row.tags.includes(t))&&!row.tags.some((t:unknown)=>typeof t!=='string'||(t.startsWith('teamclu-app-api-env-')&&!tags.includes(t)));
  const requireOwned=(row:Row)=>{if(!owned(row))throw Error('Kong entity ownership mismatch');};
  const scopedTags=[...tags,SCOPED_TAG];
  const versionTags=(scoped:boolean)=>scoped?scopedTags:tags;
  const requireVersion=(row:Row,scoped:boolean)=>{
    requireOwned(row);
    const versions=row.tags.filter((t:string)=>t.startsWith('teamclu-app-api-v'));
    if(!isDeepStrictEqual(versions,scoped?[SCOPED_TAG]:[]))throw Error('Kong entity version ownership mismatch');
  };
  const managedName=/^tc-app-api-(?:[a-f0-9]{24}|v2-[a-f0-9]{32})$/;
  const tagSpec=(row:Row)=>{requireOwned(row);const name=row.service?.name??row.name;
    const scoped=typeof name==='string'?name.startsWith(SCOPED_PREFIX):row.tags.includes(SCOPED_TAG);
    if(!isDeepStrictEqual([...row.tags].sort(),[...versionTags(scoped)].sort()))throw Error('Kong entity ownership mismatch');};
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
  async function write(method:string,path:string,body?:unknown): Promise<void> {
    const response = await request(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    void response.body?.cancel().catch(() => {});
  }
  const writeJson=(method:string,path:string,body:unknown)=>json(path,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  async function entity(kind:string,name:string,missing=false):Promise<Row|null> {
    const row=await json(`/${kind}/${segment(name)}`,undefined,missing);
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
  async function put(kind:string,name:string,spec:Row):Promise<void>{tagSpec(spec);const old=await entity(kind,name,true);
    if(old)requireVersion(old,spec.tags.includes(SCOPED_TAG));
    await write('PUT',`/${kind}/${segment(name)}`,spec);}
  async function collection(path:string):Promise<Row[]>{const rows=await pages(path);for(const row of rows){requireOwned(row);if(typeof row.id!=='string'||!row.id)throw Error('invalid Kong child entity');}return rows;}
  // The ACL tag persists proof of the opaque Kong creation receipt across controller restarts.
  const receipts = new Map<string,string>();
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
    async withdrawRoute(name) {
      if (!managedName.test(name)) throw Error('invalid managed Kong route');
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
      const byName = new Map<string, Row>();
      for (const row of old) {
        requireVersion(row,name.startsWith(SCOPED_PREFIX));
        if (!plugins.some(plugin => plugin.name === row.name) || byName.has(row.name) ||
            relation(row, 'service') !== service.id || !inert(row.route) || !inert(row.consumer)) {
          throw Error('unexpected Kong service plugin');
        }
        byName.set(row.name, row);
      }
      for (const plugin of plugins) {
        const existing = byName.get(plugin.name);
        const body = { name: plugin.name, config: plugin.config, enabled: true, protocols: plugin.protocols, tags:plugin.tags, service: { id: service.id } };
        if (existing) await write('PATCH', `/plugins/${segment(existing.id)}`, body);
        else await write('POST', path, body);
      }
    },
    async putConsumer(caller){
      const username=checkCaller(caller);
      await put('consumers',username,{username,tags:versionTags(!!caller.binding)});
    },
    async replaceCallerCredential(caller){
      const name=checkCaller(caller), scoped=!!caller.binding;
      const parent=await requireEntity('consumers',name);
      requireVersion(parent,scoped);
      const path=`/consumers/${segment(name)}/basic-auth`,old=await collection(path);
      for(const row of old){
        requireVersion(row,scoped);
        if(relation(row,'consumer')!==parent.id)throw Error('Kong credential ownership mismatch');
      }
      receipts.delete(name);
      for(const row of old)await write('DELETE',`${path}/${segment(row.id)}`);
      const receipt=await writeJson('POST',path,{username:caller.username,password:caller.password,tags:versionTags(scoped)});
      // The opaque Kong response is bound to the immutable credential identity.
      if(!receipt||typeof receipt.id!=='string'||receipt.username!==caller.username||typeof receipt.password!=='string'||!receipt.password)throw Error('Kong credential receipt unavailable');
      requireVersion(receipt,scoped);receipts.set(name,receiptTag(caller,receipt));
    },
    async replaceCallerGroups(name,replacement){
      assertUuid(name);
      const parent=await requireEntity('consumers',name),scoped=parent.tags.includes(SCOPED_TAG);
      if(!isDeepStrictEqual(replacement,[(scoped?'env-':'app-')+name]))throw Error('invalid caller ACL');
      const path=`/consumers/${segment(name)}/acls`,old=await collection(path),tag=receipts.get(name);
      if (!tag) throw Error('Missing credential receipt');
      for(const row of old){
        requireVersion(row,scoped);
        if(relation(row,'consumer')!==parent.id)throw Error('Kong ACL ownership mismatch');
      }
      for(const row of old)await write('DELETE',`${path}/${segment(row.id)}`);
      await write('POST',path,{group:replacement[0],tags:[...versionTags(scoped),tag]});
    },
    async putRoute(spec){
      const service=await requireEntity('services',spec.service.name);
      await put('routes',spec.name,{...spec,service:{id:service.id}});
    },
    async checkScopedWithdrawal(binding,current) {
      const {reservationId:id,role,keyId,appId,appEnvironmentId}=binding;
      const group='env-'+id, caller=role==='caller';
      const blocked=()=>Error('unresolved Kong withdrawal dependency');
      const plugins=await pages('/plugins');
      const candidates=new Set<string>();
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
            const hits=config.callers.filter(c=>c.reservation_id===id);
            if (!hits.length) continue;
            if (hits.length!==1 || hits[0].app_id!==appId || hits[0].app_environment_id!==appEnvironmentId)
              throw blocked();
          } else {
            const path=scopedSigningKey(keyId!).privateKeyPath;
            if (config.key_id!==keyId && config.private_key_location!==path) continue;
            if (config.target_app_id!==appId || config.target_app_environment_id!==appEnvironmentId ||
                config.key_id!==keyId || config.private_key_location!==path) throw blocked();
          }
        } else continue;
        requireVersion(plugin,true);
        candidates.add(relation(plugin,'service'));
      }
      if (candidates.size>1000 || (candidates.size && !current)) throw blocked();

      // Preflight every dependent before issuing the first DELETE. Never rely
      // on cascading parent deletion for unknown Kong plugin schemas.
      const parent=caller?await entity('consumers',id,true):null;
      const base='/consumers/'+id;
      const children:string[]=[];
      if (caller) {
        const consumers=(await pages('/consumers')).filter(r=>r.username===id || r.id===id);
        if (!isDeepStrictEqual(consumers,parent?[parent]:[])) throw blocked();
        if (parent) {
          if (!current) throw blocked();
          requireVersion(parent,true);
          assertUuid(parent.id);
          const enabled=(await json('/plugins/enabled'))?.enabled_plugins;
          const supported=['acl','basic-auth','kong-upstream-jwt','request-transformer','teamclu-fc-origin'];
          if (!Array.isArray(enabled) || !enabled.includes('acl') || !enabled.includes('basic-auth') ||
              !enabled.every(p=>supported.includes(p)) || (await pages(base+'/plugins')).length) throw blocked();
        }
        for (const kind of ['basic-auth','acls']) {
          const field=kind==='acls'?'group':'username', expected=kind==='acls'?group:id;
          const global=(await pages(kind==='acls'?'/acls':'/basic-auths')).filter(row=>
            row[field]===expected || (parent && row.consumer?.id===parent.id));
          const local=parent?await collection(base+'/'+kind):[];
          if (local.length>1 || !isDeepStrictEqual(local,global)) throw blocked();
          for(const row of local) {
            requireVersion(row,true);
            assertUuid(row.id);
            if (row[field]!==expected || relation(row,'consumer')!==parent!.id) throw blocked();
            children.push(base+'/'+kind+'/'+row.id);
          }
        }
      }
      const removals:string[]=[];
      if (candidates.size) {
        const services=await pages('/services'), routes=await pages('/routes');
        for (const serviceId of candidates) {
          assertUuid(serviceId);
          const matches=services.filter(s=>s.id===serviceId);
          if (matches.length!==1) throw blocked();
          const service=matches[0];
          requireVersion(service,true);
          if (!managedName.test(service.name) || !service.name.startsWith(SCOPED_PREFIX)) throw blocked();
          for (const r of routes.filter(r=>r.service?.id===serviceId)) {
            requireVersion(r,true);
            if (r.name!==service.name || r.expression!==INERT_ROUTE_EXPRESSION ||
                relation(r,'service')!==serviceId) throw blocked();
          }
          const attached=plugins.filter(p=>p.service?.id===serviceId);
          const acl=attached.filter(p=>p.name==='acl'), jwt=attached.filter(p=>p.name==='kong-upstream-jwt');
          if (acl.length>1 || jwt.length>1) throw blocked();
          const config=jwt[0]?.config;
          if (jwt.length && (config?.version!==2 || config.gateway_environment_id!==environmentId ||
              !Array.isArray(config.callers) || !config.callers.length || config.callers.length>100 ||
              !config.callers.every(object))) throw blocked();
          const groups=jwt.length?config.callers.map(c=>'env-'+c.reservation_id):[];
          // Publication writes the ACL before the signer. An interrupted write
          // can strand an ACL on an inert service with no signer or an older one.
          const stranded=caller && !groups.includes(group);
          const allow=acl[0]?.config?.allow;
          if (stranded) {
            if (!Array.isArray(allow) || !allow.includes(group) || allow.length>100 ||
                !inert(acl[0].config.deny)) throw blocked();
            for (const g of allow) {
              if (typeof g!=='string' || !g.startsWith('env-')) throw blocked();
              assertUuid(g.slice(4));
            }
          } else if (!jwt.length || (acl.length && (!Array.isArray(allow) ||
              !allow.every(g=>groups.includes(g))))) throw blocked();
          // Dedicated inert services only. ACL first so a retry can still
          // identify the exact signer after the first deletion succeeds.
          for (const p of [...acl,...jwt]) {
            requireVersion(p,true);
            assertUuid(p.id);
            if (relation(p,'service')!==serviceId || !inert(p.route) || !inert(p.consumer)) throw blocked();
            if (!stranded || p.name==='acl') removals.push('/plugins/'+p.id);
          }
        }
      }
      for (const path of [...removals,...children]) {
        await current!();
        await write('DELETE',path);
      }
      if (parent) {
        for (const path of ['/plugins','/basic-auth','/acls']) if ((await pages(base+path)).length) throw blocked();
        const latest=await requireEntity('consumers',id);
        requireVersion(latest,true);
        if (latest.id!==parent.id) throw blocked();
        await current!();
        await write('DELETE','/consumers/'+parent.id);
        receipts.delete(id);
      }
    },
    async narrowScopedGrants(spec) {
      const name=spec.service.name;
      if (!managedName.test(name) || !name.startsWith(SCOPED_PREFIX)) throw Error('invalid scoped service');
      const plugins=await collection('/services/'+segment(name)+'/plugins');
      const acl=plugins.find(p=>p.name==='acl'), signer=plugins.find(p=>p.name==='kong-upstream-jwt');
      const groups=acl?.config?.allow, callers=signer?.config?.callers;
      if (!acl || !signer || !Array.isArray(groups) || !groups.length || !Array.isArray(callers) ||
          callers.length>100 || !callers.every(object) || new Set(groups).size!==groups.length ||
          !groups.every(g=>callers.some(c=>'env-'+c.reservation_id===g))) return false;
      // The ACL can already be narrower after a lost response. Never restore a
      // caller present in just one policy, even if a later grant would allow it.
      const prior=structuredClone(spec);
      prior.plugins.find(p=>p.name==='acl')!.config.allow=groups;
      prior.plugins.find(p=>p.name==='kong-upstream-jwt')!.config.callers=callers;
      if (!await this.readService(prior)) return false;
      const next=structuredClone(spec);
      const policy=next.plugins.find(p=>p.name==='acl')!.config;
      const signing=next.plugins.find(p=>p.name==='kong-upstream-jwt')!.config;
      const kept=(signing.callers as Row[]).filter(c=>groups.includes('env-'+c.reservation_id) &&
        callers.some(row=>isDeepStrictEqual(row,c)));
      if (!kept.length) return false;
      policy.allow=kept.map(c=>'env-'+c.reservation_id).sort();
      signing.callers=kept;
      for (const [plugin,config] of [[acl,policy],[signer,signing]] as const) {
        if (matchesConfig(plugin.config,config)) continue;
        assertUuid(plugin.id);
        await write('PATCH','/plugins/'+plugin.id,{config});
      }
      return await this.readService(next) && await this.readRoute(next.route);
    },
    async readGrantSubset(spec){
      // A pending addition may leave the old ACL narrower. Only that delta is
      // permitted. Re-read all service, TLS, origin and plugin facts together.
      const name=spec.service.name;
      const plugins=await collection('/services/'+segment(name)+'/plugins');
      const acl=plugins.filter(p=>p.name==='acl');
      const groups=acl[0]?.config?.allow;
      if(acl.length!==1||!Array.isArray(groups)||!groups.length)return false;
      const subset=structuredClone(spec);
      const allowed=subset.plugins.find(p=>p.name==='acl')!.config;
      const granted=(allowed.allow as string[]).filter(group=>groups.includes(group));
      if(!isDeepStrictEqual(groups,granted))return false;
      allowed.allow=granted;
      if(name.startsWith(SCOPED_PREFIX)){
        const signer=subset.plugins.find(p=>p.name==='kong-upstream-jwt')!.config;
        signer.callers=(signer.callers as Row[]).filter(c=>granted.includes('env-'+c.reservation_id));
      }
      return this.readService(subset);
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
      return (!receipts.has(name) || receipts.get(name) === tag) &&
        isDeepStrictEqual(acl[0].tags.filter((t:string)=>t.startsWith('tc-receipt-')), [tag]);
    },
    async readRoute(spec){
      const row=await requireEntity('routes',spec.name),service=await requireEntity('services',spec.service.name);
      if((await pages(`/routes/${segment(spec.name)}/plugins`)).length!==0)return false;
      return row.name===spec.name&&row.expression===spec.expression&&row.priority===spec.priority&&row.strip_path===false&&row.preserve_host===false&&isDeepStrictEqual(row.protocols,['http'])&&row.service?.id===service.id&&['hosts','methods','paths','headers','snis'].every(key=>inert(row[key]));
    },
  };
}
