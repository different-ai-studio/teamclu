import { readFile } from 'node:fs/promises';
import { prepareKongSnapshot, type ApprovedKongSnapshot } from './kong-publisher.js';
/** Validate-only CLI. No DB, Secret IO, Admin writes, listeners, or continuous reconcile. */
async function main():Promise<void> {
  if(process.argv.length!==4||process.argv[2]!=='validate')throw Error();
  const data=await readFile(process.argv[3]);if(data.byteLength>10*1024*1024)throw Error();
  const snapshot=JSON.parse(data.toString('utf8')) as ApprovedKongSnapshot;
  const prepared=prepareKongSnapshot(snapshot);
  console.log(JSON.stringify({environmentId:snapshot.environmentId,generation:snapshot.generation,snapshotHash:snapshot.snapshotHash,routeCount:prepared.specs.length,callerCount:prepared.callers.length}));
}
main().catch(()=>{console.error('Stage 1 snapshot validation failed. Usage: node dist/main.js validate <snapshot.json>');process.exitCode=1;});
