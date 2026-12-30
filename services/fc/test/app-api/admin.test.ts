import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKongAdminAdapter } from '../../src/lib/app-api/kong-admin.js';
import { compileKongRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { environmentOwnerTags } from '../../src/lib/app-api/runtime-types.js';
const E='11111111-1111-4111-8111-111111111111',A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',C='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
function testAdmin(environmentId: string, fetcher: typeof fetch) {
  return createKongAdminAdapter(environmentId, 'http://127.0.0.1:8001', fetcher);
}
const tags=environmentOwnerTags(E);
const caller={environmentId:E,teamId:C,appId:A,id:C,username:'app-'+C,password:'random-password-never-public',credentialRevision:1};
const route={environmentId:E,teamId:C,targetAppId:B,gatewayHost:'b.apps.internal',upstreamOrigin:'https://fc.example.com',method:'POST',path:'/internal/api/v1/items',callerAppIds:[A],keyId:B+'-v1',privateKeyPath:'/run/secrets/app-jwt/'+B+'-v1'};
const ok=(body:any,status=200)=>new Response(body===undefined?null:JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
test('Admin rejects foreign entities on direct and list reads',async()=>{
 const admin=testAdmin(E,async()=>ok({name:'foreign',tags:['other-owner']}));
 await assert.rejects(admin.readService(compileKongRoute(route)),/ownership/);
 await assert.rejects(admin.readCaller(caller),/ownership/);
 const listed=testAdmin(E,(async()=>ok({data:[{name:'tc-app-api-owned',tags:environmentOwnerTags(C)}]})) as typeof fetch);
 await assert.rejects(listed.listManaged('routes'),/ownership/);
});
test('Admin list uses environment tags; pagination cannot change scope, path, origin or loop',async()=>{
 let n=0;
 const fetcher=(async(url,init)=>{assert.equal(init?.redirect,'error'); const u=new URL(String(url));assert.equal(u.origin,'http://127.0.0.1:8001');assert.equal(u.searchParams.get('tags'),tags.join(','));n++;return ok(n===1?{data:[{username:A,tags}],next:'/consumers?tags='+encodeURIComponent(tags.join(','))+'&offset=next'}:{data:[],next:null});}) as typeof fetch;
 assert.deepEqual(await testAdmin(E,fetcher).listManaged('consumers'),[A]);assert.equal(n,2);
 for(const next of ['http://example.com/consumers','/routes?tags='+tags.join(','),'/consumers?tags=foreign','/consumers?tags='+tags.join(',')]) {
 const admin=testAdmin(E,(async()=>ok({data:[],next})) as typeof fetch);
 await assert.rejects(admin.listManaged('consumers'),/pagination/);
 }
});
test('Admin explicitly denies redirects and never includes upstream error bodies in errors',async()=>{
 const secret='password-do-not-log';let calls=0;
 const admin=testAdmin(E,(async(_u,init)=>{calls++;assert.equal(init?.redirect,'error');return new Response(secret,{status:307,headers:{location:'https://example.com'}});}) as typeof fetch);
 await assert.rejects(admin.readCaller(caller),e=>e instanceof Error && !e.message.includes(secret));assert.equal(calls,1);
});
function memory(spec = compileKongRoute(route)) {
  const rows = new Map<string, Record<string, any>>();
  const service = { id: 'service' }, consumer = { id: 'consumer' };
  const { url, ...settings } = spec.service;
  const path = '/services/' + settings.name;
  rows.set(path, { ...settings, ...service, protocol: 'https', host: new URL(url).hostname, port: 443, path: null });
  for (const plugin of spec.plugins) {
    rows.set(path + '/plugins/' + plugin.name, { ...structuredClone(plugin), id: plugin.name, service });
  }
  rows.set('/routes/' + spec.route.name, { ...spec.route, id: 'route', service });
  const base = '/consumers/' + A;
  rows.set(base, { ...consumer, username: A, tags });
  const credential = { id: 'credential', username: caller.username, password: 'opaque-hash', tags, consumer };
  rows.set(base + '/basic-auth/credential', credential);
  const receipt = createHmac('sha256', caller.password).update(JSON.stringify([
    E, C, A, caller.credentialRevision, caller.username, credential.id, credential.password,
  ])).digest('hex');
  rows.set(base + '/acls/acl', { id: 'acl', group: 'app-' + A, tags: [...tags, 'tc-receipt-' + receipt], consumer });
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(init?.redirect, 'error');
    const key = new URL(String(url)).pathname;
    if (rows.has(key)) return ok(rows.get(key));
    if (/\/(plugins|basic-auth|acls)$/.test(key)) {
      return ok({ data: [...rows].filter(([p]) => p.startsWith(key + '/')).map(([, row]) => row) });
    }
    return ok(undefined, 404);
  };
  return { rows, fetcher, admin: testAdmin(E, fetcher) };
}
test('Admin reads service TLS, plugin configs, consumer identity, credential receipt, ACL and exact route',async()=>{
 const f=memory(),spec=compileKongRoute(route);
 assert.equal(f.rows.get('/consumers/'+A)?.username,A);
 assert.equal(await f.admin.readService(spec),true);assert.equal(await f.admin.readCaller(caller),true);
 assert.equal(await f.admin.readRoute(spec.route),true);
 f.rows.get('/services/'+spec.service.name)!.tls_verify=false;assert.equal(await f.admin.readService(spec),false);
 f.rows.get('/services/'+spec.service.name)!.tls_verify=true;
 const jwt=[...f.rows.values()].find(x=>x.name==='kong-upstream-jwt')!;jwt.config.target_app_id=A;assert.equal(await f.admin.readService(spec),false);jwt.config.target_app_id=B;
 const acl=[...f.rows.values()].find(x=>x.group)!;acl.group='app-'+B;assert.equal(await f.admin.readCaller(caller),false);acl.group='app-'+A;
 const cred=[...f.rows.values()].find(x=>x.username===caller.username)!;cred.password='changed';assert.equal(await f.admin.readCaller(caller),false);
 f.rows.get('/routes/'+spec.route.name)!.protocols=['http','https'];assert.equal(await f.admin.readRoute(spec.route),false);
});
test('Admin rejects unowned child entities', async () => {
  const f = memory(), spec = compileKongRoute(route);
  f.rows.set('/services/' + spec.service.name + '/plugins/foreign', {id:'foreign', name:'acl', tags:['other']});
  await assert.rejects(f.admin.readService(spec), /ownership/);
});

test('Admin refuses consumer and route scoped plugin overrides even when service plugin readback is valid',async()=>{
 const f=memory(),spec=compileKongRoute(route);
 f.rows.set('/consumers/'+A+'/plugins/override',{id:'override',name:'acl',tags,config:{allow:['all']}});
 assert.equal(await f.admin.readCaller(caller),false);
 f.rows.delete('/consumers/'+A+'/plugins/override');
 f.rows.set('/routes/'+spec.route.name+'/plugins/override',{id:'override',name:'basic-auth',tags,config:{anonymous:A}});
 assert.equal(await f.admin.readRoute(spec.route),false);
});
test('Admin readback rejects plugin protocols that omit HTTP execution',async()=>{
 const f=memory(),spec=compileKongRoute(route);
 const plugin=[...f.rows.values()].find(x=>x.name==='basic-auth')!;plugin.protocols=['https'];assert.equal(await f.admin.readService(spec),false);
});

test('Admin readback rejects ambiguous plugin bindings', async () => {
  const spec = compileKongRoute({ ...route, fcOriginAuth: true });
  const f = memory(spec);
  assert.equal(await f.admin.readService(spec), true);
  const base = '/services/' + spec.service.name + '/plugins/';
  f.rows.set(base + 'duplicate', { ...f.rows.get(base + 'acl'), id: 'duplicate' });
  assert.equal(await f.admin.readService(spec), false);
});
test('fresh Admin verifies credential identity against an independent ACL receipt', async () => {
  const f = memory();
  const fresh = testAdmin(E,f.fetcher);
  assert.equal(await fresh.readCaller(caller),true);
  assert.equal(await fresh.readCaller({...caller,password:'changed-password-never-public'}),false);
  const cred = [...f.rows.values()].find(x=>x.username===caller.username)!;
  cred.password='changed';
  assert.equal(await fresh.readCaller(caller),false);
});
