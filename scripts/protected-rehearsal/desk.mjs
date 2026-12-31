// Local Staff build and HTTP boundary. Never mount on a shared listener.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {checkRuntime, requirePin, reviewDigest, sealReview} from './policy.mjs';
import {operations, exact} from '../protected-operations/actions.mjs';
async function payload(req) {
  requirePin(req.headers['content-type'] === 'application/json' &&
    Number(req.headers['content-length']) <= 8192 && !req.headers['transfer-encoding']);
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  return JSON.parse(Buffer.concat(parts).toString());
}

export async function openDesk({review, live, identity, invoke, token}) {
  requirePin(process.env.NODE_ENV === 'test' && process.env.TROVAN_PROTECTED_REHEARSAL === 'local-synthetic' &&
    process.env.TROVAN_REHEARSAL_BROWSER === '1');
  const r = sealReview(review), digest = reviewDigest(r);
  checkRuntime(r,live,r.origin,Date.now());
  const files = new Map([['/', 'index.html', 'text/html'], ['/desk.js','desk.js','text/javascript'],
    ['/desk.css','desk.css','text/css']].map(([path,file,type]) =>
    [path, {type, data:readFileSync(new URL('./staff/'+file, import.meta.url))}]));
  const sessions = new Map();
  const cookie = 'trovan_local_'+randomBytes(12).toString('hex');
  const cookiePolicy = '; HttpOnly; SameSite=Strict; Path=/';
  const operate = operations(r,invoke);
  function check(login) {
    checkRuntime(r,live,r.origin,Date.now());
    const actor = identity.current(login.identity);
    requirePin(live.eligible.includes(actor.externalId) && login.expires > Date.now());
    return actor;
  }
  const server = createServer(async (req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Security-Policy',"default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'");
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    const json = value=>{
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(value));
    };
    try {
      requirePin(req.headers.host === host);
      const file = files.get(req.url);
      if (req.method === 'GET' && file) {
        res.setHeader('Content-Type',file.type+'; charset=utf-8');
        return res.end(file.data);
      }
      requirePin(req.method === 'POST' && req.url === '/operation' && req.headers.origin === origin &&
        req.headers['sec-fetch-site'] === 'same-origin');
      const data = await payload(req);
      const found = (req.headers.cookie || '').split('; ').filter(s=>s.startsWith(cookie+'='));
      requirePin(found.length <= 1);
      const key = found[0]?.slice(cookie.length+1);
      if (data.action === 'login') {
        exact(data,'action code');
        requirePin(!sessions.has(key));
        const verified = identity.redeem(data.code);
        const login = {identity:verified,expires:verified.expires};
        login.token = token(check(login), {}, verified.expires/1000-Math.floor(Date.now()/1000));
        const review = await operate(login,{action:'review'});
        const id = randomBytes(32).toString('base64url');
        sessions.set(id,login);
        res.setHeader('Set-Cookie',cookie+'='+id+cookiePolicy);
        return json(review);
      }
      const login = sessions.get(key);
      if (data.action === 'review' && !login) {
        exact(data,'action');
        return json({signedOut:true});
      }
      requirePin(login && !login.busy);
      login.busy = true;
      try {
        if (data.action === 'logout') {
          exact(data,'action');
          // On an uncertain close retain only the retry path. Never discard
          // the session cookie until the durable exit has been verified.
          // An expired grant cannot authorize even an exit. Clear local
          // identity without representing expiry as an audited early close.
          const expired = Boolean(login.grant && login.expires <= Date.now());
          if (login.grant && !expired) await operate(login,{action:'end',digest});
          identity.revoke(login.identity.role);
          sessions.delete(key);
          res.setHeader('Set-Cookie',cookie+'=; Max-Age=0'+cookiePolicy);
          return json({signedOut:true,expired});
        }
        check(login);
        const result = await operate(login,data);
        check(login);
        json(result);
      } finally { login.busy = false; }
    } catch {
      res.statusCode = 403;
      json({denied:true});
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const host = '127.0.0.1:'+server.address().port, origin = 'http://'+host;
  return {origin, close:async()=>{
    sessions.clear();
    server.close();
    server.closeIdleConnections();
    await once(server,'close');
  }};
}
