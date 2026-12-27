import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileKongRoute } from '../../src/lib/app-api/kong-route-spec.js';
import { prepareKongSnapshot, hashKongSnapshot, publishApprovedKongSnapshot, type KongPublicationAdmin, type ApprovedKongSnapshot, type PublicationFence } from '../../src/lib/app-api/kong-publication.js';
import { appJwtSigningKey } from '../../src/lib/app-api/runtime-types.js';
const E='11111111-1111-4111-8111-111111111111', A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',T='dddddddd-dddd-4ddd-8ddd-dddddddddddd',C='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const route={environmentId:E,teamId:T,targetAppId:B,gatewayHost:'b.apps.internal',upstreamOrigin:'https://fc.example.com',method:'POST',path:'/internal/api/v1/items',callerAppIds:[A],...appJwtSigningKey(B)};
export const caller={environmentId:E,teamId:T,appId:A,id:C,username:'app-'+C,password:'random-password-never-public',credentialRevision:1};
function snapshot():ApprovedKongSnapshot { const data={mode:'stage-one-internal' as const,environmentId:E,generation:1,routes:[{...route}],callers:[{...caller}]};return {...data,snapshotHash:hashKongSnapshot(data)}; }
test('compiler emits exact boundary, HTTPS verification and separate internal JWT header',()=>{
 const spec=compileKongRoute(route);assert.equal(spec.service.tls_verify,true);assert.equal(spec.service.url,'https://fc.example.com');
 assert.match(spec.route.expression,/http.method == "POST"/);assert.match(spec.route.expression,/http.path == "\/internal\/api\/v1\/items"/);
 assert.deepEqual(spec.route.protocols,['http']);assert.equal(spec.route.strip_path,false);
 const jwt=spec.plugins.find(p=>p.name==='kong-upstream-jwt')!.config;assert.equal(jwt.target_app_id,B);assert.equal(jwt.issuer,'teamclu-app-internal-kong');assert.equal(jwt.header,'X-TeamClu-Origin-Token');assert.equal(jwt.include_credential_type,false);
 assert.equal(spec.service.tags.includes('teamclu-app-api-env-'+E),true);
});
test('compiler removes the complete reserved platform identity headers and preserves signed token and business authorization',()=>{
 const spec=compileKongRoute(route);
 const remove=spec.plugins.find(p=>p.name==='request-transformer')!.config.remove as {headers:string[]};
 assert.deepEqual(remove.headers,['X-TeamClu-Caller-App','X-TeamClu-User-Id','X-TeamClu-User-Email','X-TeamClu-Org-Id']);
 assert.equal(remove.headers.includes('X-TeamClu-Origin-Token'),false);
 assert.equal(remove.headers.includes('Authorization'),false);
});
test('compiler rejects ambiguous paths, unsupported methods and weak or conflicting key bindings',()=>{
 for(const path of ['/internal/api/v1/a%2fb','/internal/api/v1/a//b','/internal/api/v1/../b','/internal/api/v1/a?b=1','/internal/api/v1/{id}','/INTERNAL/api/v1/a','/internal/api/v1/a/','/internal/api/v1/'])assert.throws(()=>compileKongRoute({...route,path}));
 for(const patch of [{method:'get'},{callerAppIds:[]},{callerAppIds:[A,A]},{privateKeyPath:route.privateKeyPath+'.pem'},{upstreamOrigin:'http://fc.example.com'},{upstreamOrigin:'https://fc.example.com/path'},{gatewayHost:'b.apps.internal:80'}])assert.throws(()=>compileKongRoute({...route,...patch}));
});
test('snapshot validates complete scope/team/membership before writes; hash excludes plaintext but includes revision',()=>{
 const s=snapshot();assert.equal(prepareKongSnapshot(s).callers[0].appId,A);
 assert.equal(hashKongSnapshot({...s,callers:[{...caller,password:'changed'}]}),s.snapshotHash);
 assert.notEqual(hashKongSnapshot({...s,callers:[{...caller,credentialRevision:2}]}),s.snapshotHash);
 for(const patch of [{snapshotHash:'0'.repeat(64)},{callers:[{...caller,teamId:C}]},{callers:[{...caller,environmentId:C}]},{callers:[]},{routes:[route,route]},{routes:[{...route,environmentId:C}]},{callers:[{...caller,username:A}]}])assert.throws(()=>prepareKongSnapshot({...s,...patch}));
});
function fixture(fail?:string) {
 const events:string[]=[];let current=true;
 const act=(name:string)=>async()=>{events.push(name);if(fail===name)throw Error('failure');};
 const admin:KongPublicationAdmin={environmentId:E,listManaged:async kind=>kind==='routes'?['old-route']:[],withdrawRoute:act('withdraw-route'),putService:act('service'),replaceServicePlugins:act('plugins'),putConsumer:act('consumer'),replaceCallerCredential:act('credential'),replaceCallerGroups:act('groups'),putRoute:act('route'),readService:async()=>{events.push('read-service');return fail!=='read-service';},readCaller:async()=>{events.push('read-caller');return fail!=='read-caller';},readRoute:async()=>{events.push('read-route');return fail!=='read-route';}};
 const fence:PublicationFence={withExclusivePublication:async(_environment,_generation,run)=>run(async()=>{if(!current)throw Error('stale fence');})};
 return {admin,fence,events,stale:()=>{current=false;}};
}
test('controller withdraws entry routes before configuring and reads security before reopening',async()=>{
 const f=fixture();const result=await publishApprovedKongSnapshot(snapshot(),()=>f.admin,f.fence);
 assert.equal(f.events[0],'withdraw-route');assert.ok(f.events.indexOf('read-service')<f.events.indexOf('route'));assert.ok(f.events.indexOf('read-caller')<f.events.indexOf('route'));assert.equal(f.events.at(-1),'read-caller');assert.equal(result.generation,1);
});
test('publication refuses invalid snapshot or wrong adapter scope without writes; fence mandatory',async()=>{
 const f=fixture();await assert.rejects(publishApprovedKongSnapshot({...snapshot(),snapshotHash:'bad'},()=>f.admin,f.fence));assert.deepEqual(f.events,[]);
 await assert.rejects(publishApprovedKongSnapshot(snapshot(),()=>({...f.admin,environmentId:C}),f.fence));assert.deepEqual(f.events,[]);
 await assert.rejects(publishApprovedKongSnapshot(snapshot(),()=>f.admin,undefined as any));assert.deepEqual(f.events,[]);
});
test('failed mutation/readback never returns applied and readback failure withdraws newly opened routes',async()=>{
 for(const step of ['service','plugins','consumer','credential','groups','read-service','read-caller','read-route']) {
 const f=fixture(step); await assert.rejects(publishApprovedKongSnapshot(snapshot(),()=>f.admin,f.fence));
 if(step==='read-route')assert.equal(f.events.at(-1),'withdraw-route');else assert.equal(f.events.includes('route'),false);
 }
});
test('stale external fence after withdrawal never reopens any route',async()=>{
 const f=fixture();f.admin.withdrawRoute=async()=>{f.events.push('withdraw-route');f.stale();};
 await assert.rejects(publishApprovedKongSnapshot(snapshot(),()=>f.admin,f.fence),/stale/);assert.deepEqual(f.events,['withdraw-route']);
});

test('snapshot rejects colliding exact host method path across different targets',()=>{
 const s=snapshot();const other={...route,targetAppId:C,...appJwtSigningKey(C)};
 const input={...s,routes:[route,other]};input.snapshotHash=hashKongSnapshot(input);
 assert.throws(()=>prepareKongSnapshot(input),/collision/);
});
test('snapshot metadata hash is independent of host locale collation',()=>{
 const s=snapshot(),other={...route,method:'GET',path:'/internal/api/v1/Items'};
 const input={...s,routes:[route,other]},expected=hashKongSnapshot(input);
 const original=String.prototype.localeCompare;
 try {String.prototype.localeCompare=function(that:string){return -original.call(this,that);};assert.equal(hashKongSnapshot(input),expected);}
 finally {String.prototype.localeCompare=original;}
});

test('registry binds native origin to exact attempt and host', () => {
  const input = { ...route, fcOriginAuth: true as const, attemptId: C };
  const plugin = compileKongRoute(input).plugins.find(p => p.name === 'teamclu-fc-origin');
  assert.deepEqual(plugin?.config, { environmentId: E, targetAppId: B, originHost: 'fc.example.com', attemptId: C });
  assert.throws(() => compileKongRoute({ ...input, attemptId: 'stale' }));
  assert.notEqual(hashKongSnapshot({...snapshot(),routes:[input]}), hashKongSnapshot({...snapshot(),routes:[{...input,attemptId:B}]}));
});

test('incremental publication leaves unchanged service, credential and route untouched even if C proof fails',async()=>{
  const desired = snapshot();
  const next = { ...route, targetAppId:C, gatewayHost:'c.apps.internal', ...appJwtSigningKey(C) };
  desired.routes.push(next);
  desired.snapshotHash = hashKongSnapshot(desired);
  const old = compileKongRoute(route).route.name, added = compileKongRoute(next).route.name;
  for (const fail of [true,false]) {
    const {admin,fence,events} = fixture();
    admin.listManaged = async kind => kind === 'consumers' ? [A] : [old];
    admin.putService = async s=>{assert.equal(s.name,added)};
    admin.putRoute = async s=>{assert.equal(s.name,added)};
    const run = publishApprovedKongSnapshot(desired,()=>admin,fence,{
      incremental:true, beforeOpeningRoutes: async()=>{if(fail)throw Error('proof');}
    });
    if(fail) await assert.rejects(run,/proof/);
    else await run;
    assert.deepEqual(events.filter(e=>!e.startsWith('read-')),['plugins']);
  }
});

test('shared credential drift withdraws every dependent route before replacement',async()=>{
  const desired = snapshot();
  desired.routes.push({...route,path:route.path+'-2'});
  desired.snapshotHash = hashKongSnapshot(desired);
  const {admin,fence,events} = fixture();
  admin.listManaged = async kind => kind === 'consumers' ? [A] : desired.routes.map(r=>compileKongRoute(r).route.name);
  admin.readCaller = async()=>events.includes('credential');
  await publishApprovedKongSnapshot(desired,()=>admin,fence,{incremental:true});
  assert.deepEqual(events.filter(e=>!e.startsWith('read-')),['withdraw-route','withdraw-route','consumer','credential','groups','route','route']);
});
