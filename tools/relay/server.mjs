// LumaTrail desktop relay (Stage 6 prototype). Node >=20, zero deps, no cloud.
// Phone (LAN) <-> this relay <-> extension (outbound long-poll).
// Remote can send chat/stop only. Approvals/consent/sign-in/payment are
// panel-only: no endpoint accepts them.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_BODY = 16384, MAX_TEXT = 4000, PAIR_TTL = 10*60e3, TOKEN_TTL = 30*24*3600e3;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const eq = (a,b)=> a.length===b.length && crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));
const redact = t => String(t).replace(/\bBearer\s+\S+/gi,'Bearer [redacted]').replace(/\bsk-[A-Za-z0-9_-]{8,}/g,'[redacted]').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g,'[redacted:email]').slice(0,80);

export function createRelay(opts={}) {
  const pairingCode = opts.pairingCode || String(crypto.randomInt(100000,1000000));
  const pairCreated = Date.now();
  let phoneHash=null, extHash=null, tokenExp=0, seq=0, pairAttempts=0;
  const queue=[]; // commands for extension
  const events=[]; // events for phone
  const audit=[];
  const waiters={ext:[],phone:[]};
  const log=(kind,id,text='')=>{ const line=`${new Date().toISOString()} ${kind} id=${id||'-'}${text?` text="${redact(text)}"`:''}`; audit.push(line); if(audit.length>500)audit.shift(); if(opts.onAudit)opts.onAudit(line); };
  const wake=k=>{ waiters[k].splice(0).forEach(r=>r()); };
  const authed=(req,hash)=>{ const t=(req.headers.authorization||'').replace(/^Bearer\s+/,''); return hash && t && Date.now()<tokenExp && eq(sha(t),hash); };
  async function body(req){ let n=0; const chunks=[]; for await(const c of req){ n+=c.length; if(n>MAX_BODY) throw new Error('too large'); chunks.push(c);} return JSON.parse(Buffer.concat(chunks).toString()||'{}'); }
  const send=(res,code,obj)=>{ res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'}); res.end(JSON.stringify(obj)); };
  const wait=(k,ms)=>new Promise(r=>{ const t=setTimeout(r,ms); waiters[k].push(()=>{clearTimeout(t);r();}); });

  const server=http.createServer(async(req,res)=>{
    const u=new URL(req.url,'http://x');
    try{
      if(req.method==='GET'&&u.pathname==='/'){ res.writeHead(200,{'content-type':'text/html'}); return res.end(PAGE); }
      if(req.method==='POST'&&u.pathname==='/api/pair'){
        if(Date.now()-pairCreated>PAIR_TTL) return send(res,410,{error:'pairing code expired; restart relay'});
        if(++pairAttempts>10) return send(res,429,{error:'too many attempts'});
        const b=await body(req);
        if(!eq(sha(String(b.code||'')),sha(pairingCode))) { log('pair-fail'); return send(res,401,{error:'bad code'}); }
        const phoneToken=crypto.randomBytes(32).toString('hex');
        const extToken=crypto.randomBytes(32).toString('hex');
        phoneHash=sha(phoneToken); extHash=sha(extToken); tokenExp=Date.now()+TOKEN_TTL;
        log('paired'); return send(res,200,{phoneToken,extToken,expiresAt:tokenExp});
      }
      if(req.method==='POST'&&u.pathname==='/api/revoke'){
        if(!authed(req,phoneHash)&&!authed(req,extHash)) return send(res,401,{error:'unauthorized'});
        phoneHash=extHash=null; queue.length=0; log('revoked'); wake('ext'); wake('phone');
        return send(res,200,{ok:true});
      }
      if(req.method==='POST'&&u.pathname==='/api/chat'){
        if(!authed(req,phoneHash)) return send(res,401,{error:'unauthorized'});
        const b=await body(req);
        if(b.type && b.type!=='chat' && b.type!=='stop') { log('remote-approval-refused',b.id); return send(res,403,{error:'remote approvals are panel-only'}); }
        const text=String(b.text||'').trim();
        if(b.type!=='stop' && (!text||text.length>MAX_TEXT)) return send(res,400,{error:'bad text'});
        const cmd={type:b.type==='stop'?'stop':'chat',id:String(b.id||crypto.randomUUID()).slice(0,64),text,at:Date.now()};
        queue.push(cmd); log(cmd.type,cmd.id,text); wake('ext');
        return send(res,202,{ok:true,id:cmd.id});
      }
      if(req.method==='GET'&&u.pathname==='/api/ext/poll'){
        if(!authed(req,extHash)) return send(res,401,{error:'unauthorized'});
        if(!queue.length) await wait('ext',20000);
        return send(res,200,{commands:queue.splice(0)});
      }
      if(req.method==='POST'&&u.pathname==='/api/ext/event'){
        if(!authed(req,extHash)) return send(res,401,{error:'unauthorized'});
        const b=await body(req);
        const ev={seq:++seq,type:String(b.type||'status').slice(0,32),id:String(b.id||'').slice(0,64),
          status:b.status?String(b.status).slice(0,64):undefined,
          text:b.text?String(b.text).slice(0,8000):undefined,
          detail:b.detail?String(b.detail).slice(0,300):undefined,at:Date.now()};
        events.push(ev); if(events.length>200)events.shift();
        log('event:'+ev.type,ev.id,ev.text||ev.detail||''); wake('phone');
        return send(res,200,{ok:true,seq});
      }
      if(req.method==='GET'&&u.pathname==='/api/events'){
        if(!authed(req,phoneHash)) return send(res,401,{error:'unauthorized'});
        const since=Number(u.searchParams.get('since')||0);
        let out=events.filter(e=>e.seq>since);
        if(!out.length){ await wait('phone',20000); out=events.filter(e=>e.seq>since); }
        return send(res,200,{events:out,seq});
      }
      if(req.method==='GET'&&u.pathname==='/api/audit'){
        if(!authed(req,extHash)) return send(res,401,{error:'unauthorized'});
        return send(res,200,{audit});
      }
      return send(res,404,{error:'not found'});
    }catch(e){ return send(res,400,{error:String(e.message||e)}); }
  });
  return {server,pairingCode,audit,queue,events,
    listen:(port=8799,host='0.0.0.0')=>new Promise(r=>server.listen(port,host,()=>r(server.address()))),
    close:()=>new Promise(r=>server.close(r))};
}

const PAGE=`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>LumaTrail relay</title><style>body{font-family:system-ui;margin:16px;background:#0b1220;color:#e8eefc}input,button{font-size:16px;padding:10px;border-radius:10px} #log{white-space:pre-wrap;margin:12px 0}</style>
<h2>LumaTrail</h2><div id=pair><input id=code inputmode=numeric placeholder="6-digit pairing code"> <button onclick=pair()>Pair</button></div>
<div id=chat hidden><div id=log></div><input id=text style="width:70%" placeholder="Message your browser agent"> <button onclick=send()>Send</button> <button onclick=stop()>Stop</button> <button onclick=revoke()>Revoke</button>
<p>Approvals, sign-in and payment stay in the extension panel.</p></div>
<script>
let tok=localStorage.getItem('lt-relay-token'),since=0;
const $=id=>document.getElementById(id), log=t=>{$('log').textContent+=t+'\\n'};
if(tok){$('pair').hidden=true;$('chat').hidden=false;poll()}
async function pair(){const r=await fetch('/api/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:$('code').value})});const j=await r.json();if(!r.ok)return alert(j.error);tok=j.phoneToken;localStorage.setItem('lt-relay-token',tok);log('Paired. Extension token (paste in Settings > Data > Relay): '+j.extToken);$('pair').hidden=true;$('chat').hidden=false;poll()}
async function send(){const text=$('text').value;$('text').value='';log('You: '+text);await fetch('/api/chat',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+tok},body:JSON.stringify({type:'chat',id:crypto.randomUUID(),text})})}
async function stop(){await fetch('/api/chat',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+tok},body:JSON.stringify({type:'stop',id:crypto.randomUUID()})});log('Stop sent')}
async function revoke(){await fetch('/api/revoke',{method:'POST',headers:{authorization:'Bearer '+tok}});localStorage.removeItem('lt-relay-token');location.reload()}
async function poll(){while(tok){try{const r=await fetch('/api/events?since='+since,{headers:{authorization:'Bearer '+tok}});const j=await r.json();for(const e of j.events||[]){since=e.seq;log(e.type+': '+(e.text||e.detail||e.status||''))}}catch(e){await new Promise(r=>setTimeout(r,2000))}}}
</script>`;

if(import.meta.url===pathToFileURL(process.argv[1]).href){
  const port=Number(process.env.RELAY_PORT||8799);
  const relay=createRelay({onAudit:l=>console.log(l)});
  const addr=await relay.listen(port);
  console.log(`LumaTrail relay on http://<this-machine-LAN-IP>:${addr.port}  pairing code: ${relay.pairingCode} (10 min)`);
  console.log('Phone: open that URL, enter code. Extension: Settings > Data > Relay, paste relay URL + extension token shown on phone.');
}
