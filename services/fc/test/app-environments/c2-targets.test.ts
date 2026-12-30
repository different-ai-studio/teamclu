import {test} from "node:test";
import assert from "node:assert/strict";
import {Hono} from "hono";
import {registerApps} from "../../src/lib/routes/apps.js";
import {createHonoRouterAdapter} from "../../src/lib/hono-adapter.js";
import {makeEnvironmentManagementRepo} from "../../src/lib/app-environments/management.js";

const appId="10000000-0000-4000-8000-000000000001";
const userId="10000000-0000-4000-8000-000000000002";
const item={appEnvironmentId:"10000000-0000-4000-8000-000000000003",name:"Live",bindingRevision:"2"};

test("assigned reviewer without environment read gets only labels for verified account",async()=>{
  const api=new Hono();
  let calls=0;
  const repo=makeEnvironmentManagementRepo({
    getCurrentUser:async()=>({data:{user:{id:userId}}}),forge:{},
    serviceRoleClient:async()=>({rpc:async(name:string,args:any)=>{
      assert.equal(name,"app_change_request");
      assert.deepEqual(args,{p_action:"targets",p_payload:{appId,userId}});
      calls++;
      return {data:{items:[{...item,remote:"private",branch:"main",config:"hidden"}]}};
    }}),
  });
  registerApps(createHonoRouterAdapter(api,{createRepository:()=>repo,createAuthRepository:()=>({})}));
  const call=(query:string)=>api.request("/v1/apps/"+appId+"/request-targets"+query,{headers:{authorization:"Bearer fixture"}});
  const response=await call("");
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{items:[item]});
  assert.equal((await call("?userId="+appId)).status,400);
  assert.equal(calls,1);
});
