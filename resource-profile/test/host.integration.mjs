import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createResourceApplication } from '../host.mjs';
import { withInspectionProfile } from './fixtures.mjs';

async function createInspection(app,asset) {
  const response=await app.fetch(new Request('http://localhost/api/inspections',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({asset}),
  }));
  assert.equal(response.status,201);
  return response.json();
}

async function readInspection(app,id) {
  const response=await app.fetch(new Request(`http://localhost/api/inspections/${id}`));
  assert.equal(response.status,200);
  return {inspection:await response.json(),etag:response.headers.get('etag')};
}

for(const backend of ['node','python']) {
  const skip = backend === 'python' && !process.env.PORTLOOM_PYTHON && process.env.PORTLOOM_TEST_PYTHON !== '1';
  test(`resource host composes and times a different application (${backend})`,{skip},async()=>{
    await withInspectionProfile(async profilePath=>{
      const app=await createResourceApplication({profilePath,backend});
      try {
        const inspection=await createInspection(app,'Lift A');
        assert.deepEqual(inspection._allowedFlows,['closeInspection']);
        const closed=await app.fetch(new Request(`http://localhost/api/inspections/${inspection.id}/close`,{method:'POST',headers:{'if-match':'"0"'}}));
        assert.equal(closed.status,200);
        assert.equal((await closed.json()).status,'CLOSED');
        const due=await createInspection(app,'Lift B');
        await app.advanceHours(1);
        assert.equal((await readInspection(app,due.id)).inspection.status,'OPEN');
        await app.advanceHours(1);
        assert.deepEqual((await readInspection(app,due.id)).inspection._allowedFlows,[]);
        assert.equal((await readInspection(app,due.id)).inspection.status,'CLOSED');
        assert.equal((await readInspection(app,due.id)).etag,'"1"');
        assert.equal((await readInspection(app,inspection.id)).etag,'"1"');
        assert.equal(app.ui.workspaces.inspection.access,'public');
      } finally { await app.close(); }
    });
  });
}
