import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKongAdminAdapter } from '../../src/lib/app-api/kong-admin.js';
import { compileKongRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { environmentOwnerTags } from '../../src/lib/app-api/runtime-types.js';
const E='11111111-1111-4111-8111-111111111111',A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',C='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
function testAdmin(environmentId: string, guard: () => Promise<void>, fetcher: typeof fetch) {
  return createKongAdminAdapter(environmentId, 'http://127.0.0.1:8001', fetcher, guard);
}
const tags=environmentOwnerTags(E);
const caller={environmentId:E,teamId:C,appId:A,id:C,username:'app-'+C,password:'random-password-never-public',credentialRevision:1};
const route={environmentId:E,teamId:C,targetAppId:B,gatewayHost:'b.apps.internal',upstreamOrigin:'https://fc.example.com',method:'POST',path:'/internal/api/v1/items',callerAppIds:[A],keyId:B+'-v1',privateKeyPath:'/run/secrets/app-jwt/'+B+'-v1'};
const ok=(body:any,status=200)=>new Response(body===undefined?null:JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
test('Admin refuses same-name foreign entity takeover and malformed ownership on list',async()=>{
 let writes=0;
 const admin=testAdmin(E,async()=>{},(async(_url,init)=>{if(init?.method && init.method!=='GET')writes++;return ok({name:'foreign',tags:['other-owner']});}) as typeof fetch);
 await assert.rejects(admin.putService(compileKongRoute(route).service),/ownership/);
 await assert.rejects(admin.putConsumer(caller),/ownership/);assert.equal(writes,0);
 const listed=testAdmin(E,async()=>{},(async()=>ok({data:[{name:'tc-app-api-owned',tags:environmentOwnerTags(C)}]})) as typeof fetch);
 await assert.rejects(listed.listManaged('routes'),/ownership/);
});
test('Admin list uses environment tags; pagination cannot change scope, path, origin or loop',async()=>{
 let n=0;
 const fetcher=(async(url,init)=>{assert.equal(init?.redirect,'error'); const u=new URL(String(url));assert.equal(u.origin,'http://127.0.0.1:8001');assert.equal(u.searchParams.get('tags'),tags.join(','));n++;return ok(n===1?{data:[{username:A,tags}],next:'/consumers?tags='+encodeURIComponent(tags.join(','))+'&offset=next'}:{data:[],next:null});}) as typeof fetch;
 assert.deepEqual(await testAdmin(E,async()=>{},fetcher).listManaged('consumers'),[A]);assert.equal(n,2);
 for(const next of ['http://example.com/consumers','/routes?tags='+tags.join(','),'/consumers?tags=foreign','/consumers?tags='+tags.join(',')]) {
 const admin=testAdmin(E,async()=>{},(async()=>ok({data:[],next})) as typeof fetch);
 await assert.rejects(admin.listManaged('consumers'),/pagination/);
 }
});
test('Admin explicitly denies redirects and never includes upstream error bodies in errors',async()=>{
 const secret='password-do-not-log';let calls=0;
 const admin=testAdmin(E,async()=>{},(async(_u,init)=>{calls++;assert.equal(init?.redirect,'error');return new Response(secret,{status:307,headers:{location:'https://example.com'}});}) as typeof fetch);
 await assert.rejects(admin.putConsumer(caller),e=>e instanceof Error && !e.message.includes(secret));assert.equal(calls,1);
});
function memory() {
 let seq=0,current=true;const writes:string[]=[],rows=new Map<string,any>();
 const parentAt=(kind:string,nameOrId:string)=>[...rows.entries()].find(([path,row])=>path===`/${kind}/${nameOrId}` || (path.split('/').length===3 && path.startsWith(`/${kind}/`) && row.id===nameOrId));
 const dependencies=(kind:string,parentPath:string,parent:any,child:string)=>{
  const field=kind==='consumers'?'consumer':kind==='services'?'service':'route';
  return [...rows.entries()].filter(([path,row])=>{
   if(child==='routes')return (path.startsWith('/routes/')&&path.split('/').length===3&&row.service?.id===parent.id)||path.startsWith(parentPath+'/routes/');
   if(child==='plugins')return row.name&&path!==parentPath&&(path.includes('/plugins/')||path.startsWith('/plugins/'))&&(row[field]?.id===parent.id||path.startsWith(parentPath+'/plugins/'));
   return path.startsWith(parentPath+'/'+child+'/')||(path.startsWith('/'+child+'/')&&row.consumer?.id===parent.id);
  });
 };
 const fetcher=(async(url,init={})=>{
 const u=new URL(String(url)),p=u.pathname,method=init.method??'GET';assert.equal(init.redirect,'error');
 if(method==='GET') {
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
 const body=JSON.parse(String(init.body));const id='id-'+(++seq);
 if(method==='PUT'){
  if(p.startsWith('/services/')){const u=new URL(body.url);const {url,...rest}=body;rows.set(p,{...rest,id,protocol:u.protocol.slice(0,-1),host:u.hostname,port:443,path:null});}
  else rows.set(p,{...body,id});return ok(rows.get(p));
 }
 if(method==='PATCH' && p.startsWith('/plugins/')){
  const plugin=[...rows.values()].find(row=>row.id===p.split('/')[2]);
  return ok(Object.assign(plugin,body));
 }
 if(method==='POST'){
  const value={...body,id};
  if(p.startsWith('/consumers/'))value.consumer={id:parentAt('consumers',p.split('/')[2])![1].id};
  if(p.endsWith('/basic-auth'))value.password='opaque-kong-hash-'+seq;
  rows.set(p+'/'+id,value);return ok(value);
 }
 throw Error('unexpected');
 }) as typeof fetch;
 return {rows,writes,fetcher,admin:testAdmin(E,async()=>{if(!current)throw Error('stale fence');},fetcher),stale:()=>{current=false;}};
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

test('controller repairs owned service plugins in place and refuses ambiguous bindings before writing', async () => {
  const f = memory(), spec = compileKongRoute({ ...route, fcOriginAuth: true });
  await f.admin.putService(spec.service);
  await f.admin.replaceServicePlugins(spec.service.name, spec.plugins);
  const existing = [...f.rows.values()].filter(row => row.service);
  const acl = existing.find(row => row.name === 'acl');
  acl.config = { allow: ['wrong'] };
  f.writes.length = 0;
  await f.admin.replaceServicePlugins(spec.service.name, spec.plugins);
  assert.deepEqual(f.writes, existing.map(row => 'PATCH /plugins/' + row.id));
  assert.equal(await f.admin.readService(spec), true);
  f.rows.set('/services/' + spec.service.name + '/plugins/duplicate', { ...acl, id: 'duplicate' });
  f.writes.length = 0;
  await assert.rejects(f.admin.replaceServicePlugins(spec.service.name, spec.plugins), /unexpected/);
  assert.deepEqual(f.writes, []);
});
test('fresh Admin verifies credential identity against an independent ACL receipt', async () => {
  const f = memory();
  await f.admin.putConsumer(caller);
  await f.admin.replaceCallerCredential(caller);
  await f.admin.replaceCallerGroups(A,['app-'+A]);
  const fresh = testAdmin(E,async()=>{},f.fetcher);
  assert.equal(await fresh.readCaller(caller),true);
  assert.equal(await fresh.readCaller({...caller,password:'changed-password-never-public'}),false);
  const cred = [...f.rows.values()].find(x=>x.username===caller.username);
  cred.password='changed';
  assert.equal(await fresh.readCaller(caller),false);
});
