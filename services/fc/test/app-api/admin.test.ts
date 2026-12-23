import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLoopbackKongAdmin } from '../../src/lib/app-api/kong-admin.js';
import { compileKongRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { hashKongSnapshot, publishApprovedKongSnapshot } from '../../src/lib/app-api/kong-publisher.js';
import { environmentOwnerTags } from '../../src/lib/app-api/runtime-types.js';
const E='11111111-1111-4111-8111-111111111111',A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',C='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const tags=environmentOwnerTags(E);
const caller={environmentId:E,teamId:C,appId:A,id:C,username:'app-'+C,password:'random-password-never-public',credentialRevision:1};
const route={environmentId:E,teamId:C,targetAppId:B,gatewayHost:'b.apps.internal',upstreamOrigin:'https://fc.example.com',method:'POST',path:'/internal/api/v1/items',callerAppIds:[A],keyId:B+'-v1',privateKeyPath:'/run/secrets/app-jwt/'+B+'-v1'};
const ok=(body:any,status=200)=>new Response(body===undefined?null:JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
test('Admin refuses same-name foreign entity takeover and malformed ownership on list',async()=>{
 let writes=0;
 const admin=createLoopbackKongAdmin(E,async()=>{},(async(_url,init)=>{if(init?.method && init.method!=='GET')writes++;return ok({name:'foreign',tags:['other-owner']});}) as typeof fetch);
 await assert.rejects(admin.putService(compileKongRoute(route).service),/ownership/);
 await assert.rejects(admin.putConsumer(caller),/ownership/);assert.equal(writes,0);
 const listed=createLoopbackKongAdmin(E,async()=>{},(async()=>ok({data:[{name:'tc-app-api-owned',tags:environmentOwnerTags(C)}]})) as typeof fetch);
 await assert.rejects(listed.listManaged('routes'),/ownership/);
});
test('Admin list uses environment tags; pagination cannot change scope, path, origin or loop',async()=>{
 let n=0;
 const fetcher=(async(url,init)=>{assert.equal(init?.redirect,'error'); const u=new URL(String(url));assert.equal(u.origin,'http://127.0.0.1:8001');assert.equal(u.searchParams.get('tags'),tags.join(','));n++;return ok(n===1?{data:[{username:A,tags}],next:'/consumers?tags='+encodeURIComponent(tags.join(','))+'&offset=next'}:{data:[],next:null});}) as typeof fetch;
 assert.deepEqual(await createLoopbackKongAdmin(E,async()=>{},fetcher).listManaged('consumers'),[A]);assert.equal(n,2);
 for(const next of ['http://example.com/consumers','/routes?tags='+tags.join(','),'/consumers?tags=foreign','/consumers?tags='+tags.join(',')]) {
 const admin=createLoopbackKongAdmin(E,async()=>{},(async()=>ok({data:[],next})) as typeof fetch);
 await assert.rejects(admin.listManaged('consumers'),/pagination/);
 }
});
test('Admin explicitly denies redirects and never includes upstream error bodies in errors',async()=>{
 const secret='password-do-not-log';let calls=0;
 const admin=createLoopbackKongAdmin(E,async()=>{},(async(_u,init)=>{calls++;assert.equal(init?.redirect,'error');return new Response(secret,{status:307,headers:{location:'https://example.com'}});}) as typeof fetch);
 await assert.rejects(admin.putConsumer(caller),e=>e instanceof Error && !e.message.includes(secret));assert.equal(calls,1);
});
/** Model the declared Kong cascade graph, not just individual endpoint map deletion. */
function memory(options: { support?: boolean; rejectSupport?: boolean; version?: string; plugins?: string[]; onGet?: (path: string) => void } = {}) {
 let seq=0,current=true;const writes:string[]=[],rows=new Map<string,any>();
 const loadedPlugins=options.plugins??['acl','basic-auth','kong-upstream-jwt','request-transformer'];
 const parentAt=(kind:string,nameOrId:string)=>[...rows.entries()].find(([path,row])=>path===`/${kind}/${nameOrId}` || (path.split('/').length===3 && path.startsWith(`/${kind}/`) && row.id===nameOrId));
 const dependencies=(kind:string,parentPath:string,parent:any,child:string)=>{
  const field=kind==='consumers'?'consumer':kind==='services'?'service':'route';
  return [...rows.entries()].filter(([path,row])=>{
   if(child==='routes')return (path.startsWith('/routes/')&&path.split('/').length===3&&row.service?.id===parent.id)||path.startsWith(parentPath+'/routes/');
   if(child==='plugins')return row.name&&path!==parentPath&&(path.includes('/plugins/')||path.startsWith('/plugins/'))&&(row[field]?.id===parent.id||path.startsWith(parentPath+'/plugins/'));
   return path.startsWith(parentPath+'/'+child+'/')||(path.startsWith('/'+child+'/')&&row.consumer?.id===parent.id);
  });
 };
 const cascade=(path:string)=>{
  const parent=rows.get(path);if(!parent)return;
  const kind=path.split('/')[1];
  if(['routes','services','consumers'].includes(kind)&&path.split('/').length===3) {
   const children=kind==='services'?['plugins','routes']:kind==='consumers'?['plugins','basic-auth','acls']:['plugins'];
   for(const child of children)for(const [key] of dependencies(kind,path,parent,child))cascade(key);
  }
  rows.delete(path);
 };
 const fetcher=(async(url,init={})=>{
 const u=new URL(String(url)),p=u.pathname,method=init.method??'GET';assert.equal(init.redirect,'error');
 if(method==='GET') {
  options.onGet?.(p);
  if(p==='/')return ok({version:options.version??'3.9.4'});
  if(p==='/plugins/enabled')return ok({enabled_plugins:loadedPlugins});
  if(rows.has(p))return ok(rows.get(p));
  const match=/^\/(routes|services|consumers)\/([^/]+)(?:\/(plugins|basic-auth|acls|routes))?$/.exec(p);
  if(match){const parent=parentAt(match[1],decodeURIComponent(match[2]));if(!parent)return ok(undefined,404);if(match[3])return ok({data:dependencies(match[1],parent[0],parent[1],match[3]).map(([,row])=>row)});return ok(parent[1]);}
  if(['/routes','/services','/consumers'].includes(p)) {
   const filter=u.searchParams.get('tags')?.split(',')??[];
   return ok({data:[...rows].filter(([key,row])=>key.startsWith(p+'/')&&key.split('/').length===3&&filter.every(t=>row.tags?.includes(t))).map(([,row])=>row)});
  }
  return ok(undefined,404);
 }
 writes.push(method+' '+p);
 if(method==='DELETE'){
  if(p.startsWith('/plugins/')){const found=[...rows].find(([,row])=>row.id===p.split('/')[2]);if(found)cascade(found[0]);}
  else cascade(p);
  return ok(undefined,204);
 }
 const body=JSON.parse(String(init.body));const id='id-'+(++seq);
 if(method==='PUT'){
  if(p.startsWith('/services/')){const u=new URL(body.url);const {url,...rest}=body;rows.set(p,{...rest,id,protocol:u.protocol.slice(0,-1),host:u.hostname,port:443,path:null});}
  else rows.set(p,{...body,id});return ok(rows.get(p));
 }
 if(method==='POST'){
  const value={...body,id};
  if(p.startsWith('/consumers/'))value.consumer={id:parentAt('consumers',p.split('/')[2])![1].id};
  if(p.endsWith('/basic-auth'))value.password='opaque-kong-hash-'+seq;
  rows.set(p+'/'+id,value);return ok(value);
 }
 throw Error('unexpected');
 }) as typeof fetch;
 const support=options.support===false?undefined:{assertSupportedSchema:async(environmentId:string,profile:string)=>{assert.equal(environmentId,E);assert.equal(profile,'teamclu-stage-one-kong-3.9.4-cascades-v1');if(options.rejectSupport)throw Error('schema support unavailable');}};
 return {rows,writes,fetcher,support,admin:createLoopbackKongAdmin(E,async()=>{if(!current)throw Error('stale fence');},fetcher,support),stale:()=>{current=false;}};
}
test('Admin reads service TLS, plugin configs, consumer identity, credential receipt, ACL and exact route',async()=>{
 const f=memory(),spec=compileKongRoute(route);
 await f.admin.putService(spec.service);await f.admin.replaceServicePlugins(spec.service.name,spec.plugins);
 await f.admin.putConsumer(caller);await f.admin.replaceCallerCredential(caller);await f.admin.replaceCallerGroups(A,['app-'+A]);
 assert.equal(f.rows.get('/consumers/'+A).username,A);
 assert.equal(await f.admin.readService(spec),true);assert.equal(await f.admin.readCaller(caller),true);
 await f.admin.putRoute(spec.route);assert.equal(await f.admin.readRoute(spec.route),true);
 f.rows.get('/services/'+spec.service.name).tls_verify=false;assert.equal(await f.admin.readService(spec),false);
 f.rows.get('/services/'+spec.service.name).tls_verify=true;
 const jwt=[...f.rows.values()].find(x=>x.name==='kong-upstream-jwt');jwt.config.target_app_id=A;assert.equal(await f.admin.readService(spec),false);jwt.config.target_app_id=B;
 const acl=[...f.rows.values()].find(x=>x.group);acl.group='app-'+B;assert.equal(await f.admin.readCaller(caller),false);acl.group='app-'+A;
 const cred=[...f.rows.values()].find(x=>x.username===caller.username);cred.password='changed';assert.equal(await f.admin.readCaller(caller),false);
 f.rows.get('/routes/'+spec.route.name).protocols=['http','https'];assert.equal(await f.admin.readRoute(spec.route),false);
});
test('Admin rejects unowned child entities and checks the fence on each write',async()=>{
 const f=memory(),spec=compileKongRoute(route);await f.admin.putService(spec.service);
 f.rows.set('/services/'+spec.service.name+'/plugins/foreign',{id:'foreign',name:'acl',tags:['other']});
 await assert.rejects(f.admin.replaceServicePlugins(spec.service.name,spec.plugins),/ownership/);assert.equal(f.writes.length,1);
 f.rows.delete('/services/'+spec.service.name+'/plugins/foreign');f.stale();
 await assert.rejects(f.admin.replaceServicePlugins(spec.service.name,spec.plugins),/stale/);assert.equal(f.writes.length,1);
});

test('Admin refuses consumer and route scoped plugin overrides even when service plugin readback is valid',async()=>{
 const f=memory(),spec=compileKongRoute(route);
 await f.admin.putService(spec.service);await f.admin.replaceServicePlugins(spec.service.name,spec.plugins);
 await f.admin.putConsumer(caller);await f.admin.replaceCallerCredential(caller);await f.admin.replaceCallerGroups(A,['app-'+A]);
 f.rows.set('/consumers/'+A+'/plugins/override',{id:'override',name:'acl',tags,config:{allow:['all']}});
 assert.equal(await f.admin.readCaller(caller),false);
 f.rows.delete('/consumers/'+A+'/plugins/override');
 await f.admin.putRoute(spec.route);f.rows.set('/routes/'+spec.route.name+'/plugins/override',{id:'override',name:'basic-auth',tags,config:{anonymous:A}});
 assert.equal(await f.admin.readRoute(spec.route),false);
});
test('Admin readback rejects plugin protocols that omit HTTP execution',async()=>{
 const f=memory(),spec=compileKongRoute(route);await f.admin.putService(spec.service);await f.admin.replaceServicePlugins(spec.service.name,spec.plugins);
 const plugin=[...f.rows.values()].find(x=>x.name==='basic-auth');plugin.protocols=['https'];assert.equal(await f.admin.readService(spec),false);
});

const managedName='tc-app-api-'+ '1'.repeat(24);
function seedParent(f:ReturnType<typeof memory>,kind:'routes'|'services'|'consumers') {
 const name=kind==='consumers'?A:managedName,id='parent-'+kind,path=`/${kind}/${name}`;
 f.rows.set(path,{id,tags,...(kind==='consumers'?{username:name}:{name})});return {id,name,path};
}
function seedChild(f:ReturnType<typeof memory>,parent:ReturnType<typeof seedParent>,kind:'plugins'|'basic-auth'|'acls'|'routes',foreign=false,field='') {
 const parentKind=parent.path.split('/')[1],relation=field||(parentKind==='routes'?'route':parentKind==='services'?'service':'consumer');
 const path=kind==='routes'?'/routes/tc-app-api-'+ '2'.repeat(24):parent.path+'/'+kind+'/child-'+f.rows.size;
 const value={id:'child-'+f.rows.size,tags:foreign?['foreign']:tags,[relation]:{id:parent.id},...(kind==='plugins'?{name:'acl'}:kind==='routes'?{name:'tc-app-api-'+ '2'.repeat(24)}:kind==='acls'?{group:'app-'+A}:{username:'app-'+C,password:'opaque-hash'})};
 f.rows.set(path,value);return {id:value.id,name:'name' in value?value.name:'',path};
}
function assertNoDelete(f:ReturnType<typeof memory>,before:string) {
 assert.equal(f.writes.some(w=>w.startsWith('DELETE ')),false);assert.equal(JSON.stringify([...f.rows]),before);
}
test('parent Route deletion preserves foreign plugin under real cascade semantics',async()=>{
 const f=memory(),parent=seedParent(f,'routes');seedChild(f,parent,'plugins',true);const before=JSON.stringify([...f.rows]);
 await assert.rejects(f.admin.deleteRoute(parent.name),/ownership/);assertNoDelete(f,before);
});
test('parent Service deletion checks plugins, dependent Routes and every dependent Route plugin',async()=>{
 for(const scenario of ['service-plugin','route','route-plugin']) {
  const f=memory(),parent=seedParent(f,'services');
  if(scenario==='service-plugin')seedChild(f,parent,'plugins',true);
  else {const child=seedChild(f,parent,'routes',scenario==='route');if(scenario==='route-plugin')seedChild(f,child,'plugins',true);}
  const before=JSON.stringify([...f.rows]);await assert.rejects(f.admin.deleteService(parent.name),/ownership/);assertNoDelete(f,before);
 }
});
test('parent Consumer deletion checks foreign plugin, Basic credential and ACL independently',async()=>{
 for(const kind of ['plugins','basic-auth','acls'] as const) {
  const f=memory(),parent=seedParent(f,'consumers');seedChild(f,parent,kind,true);const before=JSON.stringify([...f.rows]);
  await assert.rejects(f.admin.deleteConsumer(parent.name),/ownership/);assertNoDelete(f,before);
 }
});
test('parent deletions reject malformed and wrong-parent child relations before any mutation',async()=>{
 for(const [kind,childKind,field] of [['routes','plugins','route'],['services','plugins','service'],['services','routes','service'],['consumers','plugins','consumer'],['consumers','basic-auth','consumer'],['consumers','acls','consumer']] as const) {
  for(const reference of [undefined,{}, {id:'different-parent'}]) {
   const f=memory(),parent=seedParent(f,kind),child=seedChild(f,parent,childKind);f.rows.get(child.path)[field]=reference;
   // Keep the advertised nested relation collection observable even if its FK is malformed.
   if(childKind==='routes') {f.rows.delete(child.path);f.rows.set(parent.path+'/routes/malformed', {...{id:child.id,name:child.name,tags},[field]:reference});}
   const before=JSON.stringify([...f.rows]);const method=kind==='routes'?'deleteRoute':kind==='services'?'deleteService':'deleteConsumer';
   await assert.rejects(f.admin[method](parent.name),/relation/);assertNoDelete(f,before);
  }
 }
});
test('owned-only parent deletes cascade all declared dependencies and preserve unrelated entities',async()=>{
 for(const kind of ['routes','services','consumers'] as const) {
  const f=memory(),parent=seedParent(f,kind);seedChild(f,parent,'plugins');
  if(kind==='services'){const child=seedChild(f,parent,'routes');seedChild(f,child,'plugins');}
  if(kind==='consumers'){seedChild(f,parent,'basic-auth');seedChild(f,parent,'acls');}
  f.rows.set('/plugins/unrelated',{id:'unrelated',tags:['foreign'],name:'acl'});
  const method=kind==='routes'?'deleteRoute':kind==='services'?'deleteService':'deleteConsumer';await f.admin[method](parent.name);
  assert.deepEqual([...f.rows.keys()],['/plugins/unrelated']);assert.deepEqual(f.writes,[`DELETE ${parent.path}`]);
 }
});
test('destructive parent deletion requires explicit schema support and exact supported live capabilities',async()=>{
 for(const options of [{support:false},{rejectSupport:true},{version:'3.10.0'},{plugins:['acl','basic-auth','kong-upstream-jwt','request-transformer','key-auth']}]) {
  const f=memory(options),parent=seedParent(f,'consumers');seedChild(f,parent,'basic-auth');const before=JSON.stringify([...f.rows]);
  await assert.rejects(f.admin.deleteConsumer(parent.name),/schema|capabilit/);assertNoDelete(f,before);
 }
});
function emptySnapshot(){const input={mode:'stage-one-internal' as const,environmentId:E,generation:1,routes:[],callers:[]};return {...input,snapshotHash:hashKongSnapshot(input)};}
const testFence={withExclusivePublication:async(_environment:string,_generation:number,run:(assertCurrent:()=>Promise<void>)=>Promise<unknown>)=>run(async()=>{})};
test('publisher initial Route withdrawal refuses foreign cascading plugins',async()=>{
 const f=memory(),parent=seedParent(f,'routes');seedChild(f,parent,'plugins',true);const before=JSON.stringify([...f.rows]);
 await assert.rejects(publishApprovedKongSnapshot(emptySnapshot(),guard=>createLoopbackKongAdmin(E,guard,f.fetcher,f.support),testFence as any),/ownership/);assertNoDelete(f,before);
});
test('publisher stale Service and Consumer cleanup refuses foreign cascading dependents',async()=>{
 for(const kind of ['services','consumers'] as const) {
  const f=memory(),parent=seedParent(f,kind);seedChild(f,parent,kind==='services'?'routes':'acls',true);const before=JSON.stringify([...f.rows]);
  await assert.rejects(publishApprovedKongSnapshot(emptySnapshot(),guard=>createLoopbackKongAdmin(E,guard,f.fetcher,f.support),testFence as any),/ownership/);assertNoDelete(f,before);
 }
});
test('publisher owned-only withdrawal and stale cleanup remove declared cascades',async()=>{
 const f=memory();for(const kind of ['routes','services','consumers'] as const){const parent=seedParent(f,kind);seedChild(f,parent,'plugins');if(kind==='services'){const child=seedChild(f,parent,'routes');seedChild(f,child,'plugins');}if(kind==='consumers'){seedChild(f,parent,'basic-auth');seedChild(f,parent,'acls');}}
 assert.deepEqual(await publishApprovedKongSnapshot(emptySnapshot(),guard=>createLoopbackKongAdmin(E,guard,f.fetcher,f.support),testFence as any),{generation:1,routeNames:[]});assert.equal(f.rows.size,0);
});
test('parent delete rechecks existing fence after full cascade inventory',async()=>{
 let f:ReturnType<typeof memory>;f=memory({onGet:path=>{if(path.endsWith('/plugins')&&path.startsWith('/routes/'))f.stale();}});
 const parent=seedParent(f,'routes');seedChild(f,parent,'plugins');const before=JSON.stringify([...f.rows]);
 await assert.rejects(f.admin.deleteRoute(parent.name),/stale fence/);assertNoDelete(f,before);
});
test('parent deletion rejects malformed or foreign additional plugin relations',async()=>{
 for(const reference of [{id:'foreign-consumer'}, {id:'foreign-consumer',username:'alias'}, false]) {
  const f=memory(),parent=seedParent(f,'routes'),plugin=seedChild(f,parent,'plugins');
  f.rows.set('/consumers/'+B,{id:'foreign-consumer',username:B,tags:['foreign']});f.rows.get(plugin.path).consumer=reference;
  const before=JSON.stringify([...f.rows]);await assert.rejects(f.admin.deleteRoute(parent.name),/ownership|relation/);assertNoDelete(f,before);
 }
});
