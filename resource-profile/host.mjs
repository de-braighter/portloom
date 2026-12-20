import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileProfileFile } from './compiler.mjs';

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const START_TIMEOUT_MS = 15000;
const CLOSE_TIMEOUT_MS = 5000;
const MAX_DIAGNOSTIC_CHARS = 8192;

async function startNode({specPath, hooksPath, databasePath, realtime}) {
  const {createApplication} = await import('../node-backend/dist/runtime/application.js');
  const hookModule = hooksPath ? await import(pathToFileURL(resolve(hooksPath))) : undefined;
  const hooks = hookModule?.default ?? hookModule;
  return createApplication({specPath, databasePath, realtime, hooks});
}

function awaitPythonEndpoints(child) {
  let stdout = '';
  let stderr = '';
  let ready = false;
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_DIAGNOSTIC_CHARS); });
  return new Promise((resolveReady, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Python host startup timed out: ${stderr}`));
    }, START_TIMEOUT_MS);
    function fail(error) { clearTimeout(timeout); reject(error); }
    child.once('error', fail);
    child.once('exit', code => fail(new Error(`Python host exited ${code}: ${stderr}`)));
    child.stdout.on('data', chunk => {
      if (ready) return;
      stdout = (stdout + chunk).slice(-MAX_DIAGNOSTIC_CHARS);
      const http = stdout.match(/^HTTP_URL=(\S+)/m);
      const control = stdout.match(/^CONTROL_URL=(\S+)/m);
      if (http && control) {
        ready = true;
        stdout = '';
        clearTimeout(timeout);
        resolveReady({httpUrl: http[1], controlUrl: control[1]});
      }
    });
  });
}

async function closePython(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.stdin.once('error', () => child.kill());
  child.stdin.end('\n');
  const timeout = setTimeout(() => child.kill(), CLOSE_TIMEOUT_MS);
  try { await exit; } finally { clearTimeout(timeout); }
}

async function startPython({specPath, hooksPath, databasePath, realtime, pythonExecutable}) {
  const args = ['-B', '-u', '-m', 'portloom_py.application', '--spec', specPath, '--database', databasePath];
  if (hooksPath) args.push('--hooks', resolve(hooksPath));
  if (realtime) args.push('--realtime');
  const python = spawn(pythonExecutable, args, {
    env: {...process.env, PYTHONPATH: [join(projectRoot,'python'),process.env.PYTHONPATH].filter(Boolean).join(delimiter)},
    stdio: ['pipe','pipe','pipe'], windowsHide: true,
  });
  let endpoints;
  try { endpoints = await awaitPythonEndpoints(python); }
  catch (error) { await closePython(python); throw error; }
  const {httpUrl, controlUrl} = endpoints;
  return {
    async fetch(request) {
      const url = new URL(request.url);
      return fetch(`${httpUrl}${url.pathname}${url.search}`, {
        method: request.method, headers: request.headers,
        body: ['GET','HEAD'].includes(request.method) ? undefined : await request.arrayBuffer(),
      });
    },
    async advanceHours(hours) {
      const response = await fetch(`${controlUrl}/__portloom/clock/advance`, {
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({duration:`PT${hours}H`}),
      });
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    },
    close: () => closePython(python),
  };
}

/** Compile once per application instance and start an existing, language-specific runtime. */
export async function createResourceApplication({
  profilePath, hooksPath, databasePath=':memory:', backend='node', realtime=false,
  pythonExecutable=process.env.PORTLOOM_PYTHON ?? 'python',
}) {
  if (!['node','python'].includes(backend)) throw new Error(`Unknown backend '${backend}'`);
  const generatedDir = await mkdtemp(join(tmpdir(),'portloom-resource-'));
  try {
    const {openapi,ui} = await compileProfileFile(resolve(profilePath),generatedDir);
    const options = {specPath:join(generatedDir,'openapi.json'),hooksPath,databasePath,realtime,pythonExecutable};
    const application = await (backend === 'node' ? startNode(options) : startPython(options));
    let closed = false;
    return {
      openapi, ui, generatedDir,
      fetch: request => application.fetch(request),
      advanceHours: hours => application.advanceHours(hours),
      async close() {
        if (closed) return;
        closed = true;
        try { await application.close(); }
        finally { await rm(generatedDir,{recursive:true,force:true}); }
      },
    };
  } catch (error) {
    await rm(generatedDir,{recursive:true,force:true});
    throw error;
  }
}
