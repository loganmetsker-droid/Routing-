// Standalone, single-operator supervised process. Not a route, deploy job,
// browser login or credential vending service. Secrets only via a private pipe.
import {pathToFileURL} from 'node:url';
import {fstatSync} from 'node:fs';
import {review, authorizeRuntime, roles} from './policy.mjs';
import {requirePin} from './integrity.mjs';

function parse(text) {
  // JSON.parse errors can contain part of a credential or the review itself.
  try { return JSON.parse(text); } catch { requirePin(false); }
}

export function settings(env) {
  const r = review(parse(env.TROVAN_OPERATIONS_REVIEW));
  requirePin(roles.includes(env.TROVAN_OPERATIONS_ROLE));
  authorizeRuntime(r,env,Date.now(),env.TROVAN_OPERATIONS_ROLE);
  requirePin(env.JWT_SECRET?.length >= 32 && env.TROVAN_OPERATIONS_DATABASE_PASSWORD?.length >= 16 &&
    env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && !env.DATABASE_URL && !env.PGOPTIONS &&
    !env.NODE_USE_ENV_PROXY && !env.NODE_EXTRA_CA_CERTS &&
    new Set([env.JWT_SECRET,env.TROVAN_OPERATIONS_DATABASE_PASSWORD,env.STAFF_WORKOS_API_KEY,
      env.WORKOS_API_KEY,env.STRIPE_SECRET_KEY]).size === 5 &&
    [env.STAFF_WORKOS_API_KEY,env.WORKOS_API_KEY].every(key=>/^sk_test_[a-zA-Z0-9_-]+$/.test(key)));
  return r;
}

export async function target(manager,r) {
  const [row] = await manager.query(`SELECT current_database() AS db,current_user AS caller,
    clock_timestamp() AS now FROM pg_stat_ssl s JOIN pg_roles p ON p.rolname=current_user
    WHERE pid=pg_backend_pid() AND ssl AND NOT p.rolsuper AND NOT p.rolcreaterole
      AND NOT p.rolcreatedb AND NOT p.rolbypassrls AND session_user=current_user`);
  requirePin(row?.db === r.database && row.caller === r.databaseRole &&
    row.now instanceof Date && Number.isSafeInteger(row.now.getTime()));
  return row.now.getTime();
}

async function* messages(input) {
  const decoder = new TextDecoder('utf-8',{fatal:true});
  const line = Buffer.alloc(8192);
  let length = 0;
  for await (const raw of input) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    for (const byte of chunk) {
      if (byte === 10) {
        const data = parse(decoder.decode(line.subarray(0,length)));
        length = 0;
        yield data;
      } else {
        requirePin(length < line.length);
        line[length++] = byte;
      }
    }
  }
  requirePin(!length);
}

export async function serve(input,output,open,closes) {
  requirePin(!input.isTTY && !output.isTTY);
  let session, timer, pendingWrite, stopped = false, deadline = closes;
  const active = ()=>requirePin(!stopped && !output.destroyed && !output.writableEnded &&
    Number.isSafeInteger(deadline) && Date.now() < deadline);
  const stop = ()=>{
    stopped = true;
    input.destroy();
    if (pendingWrite) {
      output.destroy();
      pendingWrite();
    }
  };
  const stopAt = end=>{
    requirePin(Number.isSafeInteger(end));
    deadline = Math.min(deadline,end);
    active();
    clearTimeout(timer);
    timer = setTimeout(stop,Math.max(1,deadline-Date.now()));
  };
  active();
  output.on('error',stop);
  output.on('close',stop);
  try {
    stopAt(closes);
    for await (const message of messages(input)) {
      active();
      let response;
      if (!session) {
        session = await open(message);
        stopAt(session.expires);
        response = {ready:true,expires:deadline};
      } else {
        response = await session.request(message);
      }
      active();
      // One response at a time, including small writes. The deadline must
      // also interrupt a blocked reader, not just a stalled input stream.
      await new Promise(resolve=>{
        pendingWrite = resolve;
        output.write(JSON.stringify(response)+'\n',error=>{
          if (!error) resolve(); // Writable emits 'error' on failure.
        });
      });
      pendingWrite = undefined;
      active();
    }
    active();
    requirePin(session);
  } catch {
    requirePin(false);
  } finally {
    clearTimeout(timer);
    output.off('error',stop);
    output.off('close',stop);
    try { await session?.close(); } catch { requirePin(false); }
  }
}

async function main() {
  requirePin(process.argv.length === 2 && !process.stdin.isTTY && !process.stdout.isTTY);
  for (const fd of [0,1]) {
    const descriptor = fstatSync(fd);
    requirePin(descriptor.isFIFO() || descriptor.isSocket());
  }
  const env = process.env;
  const manifest = settings(env);
  const {DataSource,entities,JwtService,ProtectedWorkos} = await import('./services.mjs');
  const {openSession} = await import('./session.mjs');
  const db = await new DataSource({type:'postgres',host:manifest.databaseHost,port:5432,
    username:manifest.databaseRole,password:env.TROVAN_OPERATIONS_DATABASE_PASSWORD,
    database:manifest.database,ssl:{rejectUnauthorized:true,servername:manifest.databaseHost},
    entities,installExtensions:false,synchronize:false,migrationsRun:false,logging:false,connectTimeoutMS:5000,
    extra:{max:2,options:'-c search_path=public -c idle_in_transaction_session_timeout=20000'}}).initialize();
  try {
    const verifier = new JwtService({secret:env.JWT_SECRET});
    const workos = new ProtectedWorkos({get:key=>env[key]});
    await serve(process.stdin,process.stdout,
      credentials=>openSession({db,verifier,workos,env,manifest,target},credentials),manifest.closes);
  } finally {
    await db.destroy();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(()=>{
    process.stderr.write('Protected operation unavailable. Inspect existing receipts before any retry.\n');
    process.exitCode = 1;
  });
}
