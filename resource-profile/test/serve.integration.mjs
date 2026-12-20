import assert from 'node:assert/strict';
import { get } from 'node:http';
import { test } from 'node:test';
import { serveResourceApplication } from '../serve.mjs';
import { withInspectionProfile } from './fixtures.mjs';

test('local web host serves generated UI and rejects foreign origins and hosts',async()=>{
  await withInspectionProfile(async profilePath=>{
    const server=await serveResourceApplication({profilePath});
    try {
      const origin=new URL(server.url).origin;
      const page=await fetch(server.url);
      assert.equal(page.status,200);
      assert.match(await page.text(),/<div id="root"><\/div>/);
      const malformed=await fetch(`${origin}/%zz`);
      assert.equal(malformed.status,400,'malformed asset URL must be rejected');
      const contract=await fetch(`${origin}/openapi.json`);
      assert.equal(contract.status,200);
      assert.equal((await contract.json()).paths['/api/inspections'].post.operationId,'createInspection');
      const body=JSON.stringify({asset:'Lift A'});
      const foreign=await fetch(`${origin}/api/inspections`,{method:'POST',headers:{origin:'https://untrusted.example','content-type':'text/plain'},body});
      assert.equal(foreign.status,403,'foreign origin must not create a resource');
      const foreignHostStatus=await new Promise((done,reject)=>{
        get(`${origin}/openapi.json`,{headers:{host:'untrusted.example'}},response=>{
          response.resume();
          response.on('end',()=>done(response.statusCode));
        }).on('error',reject);
      });
      assert.equal(foreignHostStatus,403,'foreign Host must not expose the loopback API');
      const local=await fetch(`${origin}/api/inspections`,{method:'POST',headers:{origin,'content-type':'application/json'},body});
      assert.equal(local.status,201);
      const listed=await fetch(`${origin}/api/inspections/search`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
      assert.equal((await listed.json()).totalElements,1);
    } finally { await server.close(); }
  });
});
