import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createResourceApplication } from './host.mjs';

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const contentTypes = {'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};
const frontendHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Portloom</title></head><body><div id="root"></div><script type="module" src="/main.jsx"></script></body></html>';
const frontendEntry = `import { mountPortloomApplication } from '@portloom/react';
import 'bootstrap/dist/css/bootstrap.min.css';
import '@portloom/react/styles.css';
import openapi from './openapi.json';
import manifest from './ui.json';
mountPortloomApplication({openapi,manifest,element:document.getElementById('root'),brandLabel:openapi.info.title});
`;

async function buildFrontend(app) {
  const directory = app.generatedDir;
  const uiRoot = join(projectRoot,'ui');
  const packages = join(uiRoot,'packages');
  const modules = join(uiRoot,'node_modules');
  const {build} = await import(pathToFileURL(join(modules,'vite/dist/node/index.js')));
  await Promise.all([
    writeFile(join(directory,'index.html'),frontendHtml),
    writeFile(join(directory,'main.jsx'),frontendEntry),
  ]);
  const built = join(directory,'dist');
  await build({
    root:directory, configFile:false, logLevel:'warn',
    esbuild:{jsx:'automatic'},
    resolve:{
      alias:[
        {find:'@portloom/react/styles.css',replacement:join(packages,'react/dist/bootstrap-portloom.css')},
        {find:'@portloom/client-core',replacement:join(packages,'client-core/dist/index.js')},
        {find:'@portloom/react',replacement:join(packages,'react/dist/index.js')},
        {find:'react-dom',replacement:join(modules,'react-dom')},
        {find:'react',replacement:join(modules,'react')},
        {find:'bootstrap',replacement:join(modules,'bootstrap')},
      ],
      dedupe:['react','react-dom'],
    },
    build:{outDir:built,target:'es2022',emptyOutDir:true},
  });
  return built;
}

function routePattern(path) {
  const parts = path.split('/').map(part => /^\{[^}]+\}$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
  return new RegExp(`^${parts.join('/')}$`);
}

function acceptsLocalRequest(req, port) {
  const suffix = port === 80 ? '' : `:${port}`;
  const host = req.headers.host?.toLowerCase();
  const local = new Set([`127.0.0.1${suffix}`, `localhost${suffix}`]);
  if (!local.has(host)) return false;
  const origin = req.headers.origin;
  return origin === undefined || origin === `http://${host}`;
}

async function forwardRequest(app, req, res, url) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const response = await app.fetch(new Request(url,{
    method:req.method,headers:req.headers,
    body:['GET','HEAD'].includes(req.method) || !body.length ? undefined : body,
  }));
  res.writeHead(response.status,Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

async function sendAsset(built, pathname, res) {
  let decodedPath;
  try { decodedPath = decodeURIComponent(pathname); }
  catch { res.writeHead(400); res.end('Malformed path'); return; }
  const asset = resolve(built,`.${decodedPath}`);
  const file = extname(asset) && asset.startsWith(built+sep) ? asset : join(built,'index.html');
  try {
    const data = await readFile(file);
    res.writeHead(200,{'content-type':contentTypes[extname(file)] ?? 'application/octet-stream'});
    res.end(data);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    res.writeHead(404); res.end('Not found');
  }
}

/** Serve the compiled resource profile and its generic React workspace over loopback HTTP. */
export async function serveResourceApplication(options) {
  const app = await createResourceApplication({...options,realtime:true});
  let server;
  try {
    if (!Object.keys(app.ui.workspaces ?? {}).length) throw new Error('Web host requires at least one workspace');
    const built = await buildFrontend(app);
    const apiPatterns = Object.keys(app.openapi.paths).map(routePattern);
    server = createServer(async (req,res) => {
      try {
        if (!acceptsLocalRequest(req, server.address().port)) {
          res.writeHead(403, {'content-type':'application/problem+json'});
          res.end(JSON.stringify({title:'Local origin required',status:403,errorCode:'LOCAL_ORIGIN_REQUIRED'}));
          return;
        }
        const url = new URL(req.url,'http://127.0.0.1');
        if (url.pathname === '/openapi.json' || apiPatterns.some(pattern=>pattern.test(url.pathname)) || url.pathname.startsWith('/api/') || !['GET','HEAD'].includes(req.method)) {
          await forwardRequest(app,req,res,url);
        } else {
          await sendAsset(built,url.pathname,res);
        }
      } catch(error) {
        console.error(error);
        if (!res.headersSent) res.writeHead(500);
        res.end('Unexpected server error');
      }
    });
    await new Promise((done,reject) => {
      server.once('error',reject);
      server.listen(options.port ?? 0,'127.0.0.1',done);
    });
    let closed = false;
    return {
      url:`http://127.0.0.1:${server.address().port}${app.ui.defaultRoute ?? '/'}`,
      async close() {
        if (closed) return;
        closed = true;
        try { await new Promise(done=>{server.close(done);server.closeAllConnections();}); }
        finally { await app.close(); }
      },
    };
  } catch(error) {
    if (server?.listening) server.close();
    await app.close();
    throw error;
  }
}

async function main() {
  const {positionals,values} = parseArgs({allowPositionals:true,options:{
    hooks:{type:'string'},backend:{type:'string',default:'node'},database:{type:'string',default:':memory:'},port:{type:'string',default:'0'},
  }});
  if(positionals.length !== 1) throw new Error('Usage: node resource-profile/serve.mjs PROFILE [--hooks MODULE] [--backend node|python] [--database FILE] [--port NUMBER]');
  const port = Number(values.port);
  if (!Number.isInteger(port) || port<0 || port>65535) throw new Error('Port must be a valid integer');
  const server = await serveResourceApplication({profilePath:positionals[0],hooksPath:values.hooks,backend:values.backend,databasePath:values.database,port});
  console.log(`UI_URL=${server.url}`);
  const shutdown = async()=>{await server.close();process.exit(0);};
  process.once('SIGINT',shutdown);
  process.once('SIGTERM',shutdown);
  process.stdin.resume();
  process.stdin.once('end',shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
