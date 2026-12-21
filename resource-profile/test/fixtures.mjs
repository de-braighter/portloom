import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const profile = {
  version:'1.0', title:'Equipment inspections',
  resources:{inspection:{
    path:'/api/inspections', access:'public', fields:{asset:{type:'string',minLength:1}},
    state:{initial:'OPEN',terminal:['CLOSED']}, create:{},read:{},search:{filters:['status']},
    flows:{closeInspection:{from:['OPEN'],to:'CLOSED',publish:{path:'close'}},expire:{from:['OPEN'],to:'CLOSED'}},
    timers:{expire:{flow:'expire',after:'PT2H'}},
    workspace:{path:'/inspections',columns:['asset','status'],filters:['status']},
  }},
};

export async function withInspectionProfile(run) {
  const directory=await mkdtemp(join(tmpdir(),'portloom-resource-test-'));
  try {
    const profilePath=join(directory,'profile.json');
    await writeFile(profilePath,JSON.stringify(profile));
    await run(profilePath);
  } finally { await rm(directory,{recursive:true,force:true}); }
}
