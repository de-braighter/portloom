import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createResourceApplication } from '../host.mjs';

const profile = {
  version: '1.0', title: 'Inspections',
  resources: {
    inspection: {
      path: '/api/inspections', fields: { asset: {type:'string',minLength:1} },
      state: {initial:'OPEN',terminal:['CLOSED']},
      create: {}, read: {}, search: {filters:['status']},
      flows: {closeInspection:{from:['OPEN'],to:'CLOSED',publish:{path:'close'}}},
      workspace: {path:'/inspections',access:'public',columns:['asset','status'],filters:['status']},
    },
  },
};

test('resource host composes a different application without handwritten routes', async () => {
  const directory = await mkdtemp(join(tmpdir(),'portloom-resource-host-test-'));
  let app;
  try {
    const profilePath = join(directory,'profile.json');
    await writeFile(profilePath,JSON.stringify(profile));
    app = await createResourceApplication({profilePath});
    const response = await app.fetch(new Request('http://localhost/api/inspections', {
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({asset:'Lift A'}),
    }));
    assert.equal(response.status,201);
    const inspection = await response.json();
    assert.deepEqual(inspection._allowedFlows,['closeInspection']);
    const closed = await app.fetch(new Request(`http://localhost/api/inspections/${inspection.id}/close`,{method:'POST',headers:{'if-match':'"0"'}}));
    assert.equal(closed.status,200);
    assert.equal((await closed.json()).status,'CLOSED');
    assert.equal(app.ui.workspaces.inspection.access,'public');
  } finally {
    await app?.close();
    await rm(directory,{recursive:true,force:true});
  }
});
