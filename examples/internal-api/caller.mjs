import {request} from 'node:http';

// Hangzhou dev only. Use deployment constants for host, method and path, never request fields.
export async function callProvider(host,method,path,env=process.env){
  if(typeof host!=='string'||! /^(a-[0-9a-hjkmnp-tv-z]{12}\.)?qa-app-api\.dev\.teamclu\.cn$/.test(host)||
    !['GET','HEAD'].includes(method)||!/^\/internal\/api\/v1\/[a-zA-Z0-9_~-]+(?:\/[a-zA-Z0-9_~-]+)*$/.test(path))
    throw Error('Invalid internal request');
  const username=env.TEAMCLU_INTERNAL_API_USERNAME, password=env.TEAMCLU_INTERNAL_API_PASSWORD;
  if(!username||!password)throw Error('Caller not deployed');
  return new Promise((resolve,reject)=>{
    const req=request({
      hostname:'alb-xhso7vqg0h2z2oari0.cn-hangzhou.alb.aliyuncsslb.com',port:18080,
      headers:{host},method,path,auth:username+':'+password,signal:AbortSignal.timeout(5000)
    },res=>{
      res.on('error',()=>reject(Error('Internal response unavailable')));
      res.on('end',()=>resolve({status:res.statusCode,requestId:res.headers['x-kong-request-id']}));
      res.resume();
    });
    req.on('error',()=>reject(Error('Internal request unavailable')));
    req.end();
  });
}
