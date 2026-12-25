
// Gmail/Drive (Google PKCE) + GitHub (device flow, no secret) connectors.
// Tokens vault-only; tools return redacted metadata/selected text only.
import { parseAuthRedirect, pkceChallenge, randomToken, validClientId, GOOGLE_AUTH_ENDPOINT, GOOGLE_TOKEN_ENDPOINT, GOOGLE_REVOKE_ENDPOINT } from '@src/lumatrail/google-calendar';
import { DRIVE_SCOPES, GITHUB_ACCESS_TOKEN, GITHUB_API, GITHUB_DEVICE_CODE, GITHUB_SCOPES, GMAIL_SCOPE, driveListUrl, driveReadUrl, formatDrive, formatGithubRepo, formatGmail, githubRepoPath, gmailListUrl, gmailMetaUrl, parseOAuthTokens, validGithubClientId } from '@src/lumatrail/connector-apis';
import type { OAuthTokens } from '@src/lumatrail/connector-apis';
import { clearConnectorTokens, connectorConnected, getConnectorClientId, readConnectorTokens, setConnectorClientId, writeConnectorTokens } from '@src/store/connectors';
import type { ConnectorKey } from '@src/store/connectors';
import { vaultSession } from '@src/store/vault';
export interface ConnectorDeps{fetchFn:typeof fetch;launchAuth:(u:string)=>Promise<string>;redirectUri:()=>string}
const real:ConnectorDeps={fetchFn:(...a)=>fetch(...a),launchAuth:url=>new Promise((res,rej)=>chrome.identity.launchWebAuthFlow({url,interactive:true},x=>chrome.runtime.lastError||!x?rej(new Error(chrome.runtime.lastError?.message??'Sign-in cancelled')):res(x))),redirectUri:()=>chrome.identity.getRedirectURL()};
const SCOPES:Record<'gmail'|'drive',readonly string[]>={gmail:[GMAIL_SCOPE],drive:DRIVE_SCOPES};
async function post(deps:ConnectorDeps,url:string,body:URLSearchParams,headers:Record<string,string>={}){const res=await deps.fetchFn(url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',accept:'application/json',...headers},body});const j=await res.json().catch(()=>({}));if(!res.ok)throw new Error(`OAuth request failed (${res.status})`);return j;}
export async function connectGoogleConnector(kind:'gmail'|'drive',clientId:string,deps:ConnectorDeps=real){
 if(!validClientId(clientId))throw new Error('That does not look like a Google OAuth client ID');
 if(!vaultSession.unlocked)throw new Error('Unlock the vault first; tokens are stored only there');
 const verifier=randomToken(48),state=randomToken(24),redirectUri=deps.redirectUri();
 const u=new URL(GOOGLE_AUTH_ENDPOINT);u.searchParams.set('client_id',clientId.trim());u.searchParams.set('redirect_uri',redirectUri);u.searchParams.set('response_type','code');u.searchParams.set('scope',SCOPES[kind].join(' '));u.searchParams.set('state',state);u.searchParams.set('code_challenge',await pkceChallenge(verifier));u.searchParams.set('code_challenge_method','S256');u.searchParams.set('access_type','offline');u.searchParams.set('prompt','consent');
 const {code}=parseAuthRedirect(await deps.launchAuth(u.toString()),state);
 const j=await post(deps,GOOGLE_TOKEN_ENDPOINT,new URLSearchParams({client_id:clientId.trim(),code,code_verifier:verifier,grant_type:'authorization_code',redirect_uri:redirectUri}));
 await writeConnectorTokens(kind,parseOAuthTokens(j,SCOPES[kind]));await setConnectorClientId(kind,clientId);
}
export async function disconnectConnector(kind:ConnectorKey,deps:ConnectorDeps=real){
 try{if(vaultSession.unlocked){const t=readConnectorTokens(kind);const tok=t?.refreshToken??t?.accessToken;
  if(tok&&kind!=='github')await deps.fetchFn(GOOGLE_REVOKE_ENDPOINT,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:tok})});
  // GitHub token revocation needs app secret; local removal + user revoke link in docs.
 }}catch{/* best effort */} await clearConnectorTokens(kind);
}
async function fresh(kind:'gmail'|'drive',deps:ConnectorDeps):Promise<OAuthTokens>{
 if(!(await getConnectorClientId(kind)))throw new Error(`${kind} is not configured: add your OAuth client ID in Settings → Data → Connectors`);
 if(!(await connectorConnected(kind)))throw new Error(`${kind} is not connected (Settings → Data → Connectors)`);
 if(!vaultSession.unlocked)throw new Error('Vault is locked; unlock it, then retry');
 const t=readConnectorTokens(kind);if(!t)throw new Error(`${kind} is not connected`);
 if(t.expiresAt>Date.now()+60_000)return t;
 if(!t.refreshToken)throw new Error(`${kind} session expired; reconnect`);
 const j=await post(deps,GOOGLE_TOKEN_ENDPOINT,new URLSearchParams({client_id:await getConnectorClientId(kind),refresh_token:t.refreshToken,grant_type:'refresh_token'}));
 const n=parseOAuthTokens(j,SCOPES[kind],Date.now(),t.refreshToken);await writeConnectorTokens(kind,n);return n;
}
async function getJson(deps:ConnectorDeps,url:string,token:string){const res=await deps.fetchFn(url,{headers:{authorization:`Bearer ${token}`,accept:'application/json'}});if(!res.ok)throw new Error(`Connector request failed (${res.status})`);return res.json();}
export async function gmailSearch(query:string,deps:ConnectorDeps=real){const t=await fresh('gmail',deps);const list=await getJson(deps,gmailListUrl(query),t.accessToken) as Record<string,unknown>;
 const ids=((list.messages as Record<string,unknown>[]|undefined)??[]).slice(0,10).map(m=>String(m.id));const msgs=[];for(const id of ids)msgs.push(await getJson(deps,gmailMetaUrl(id),t.accessToken));return formatGmail(msgs);}
export async function driveSearch(query:string,deps:ConnectorDeps=real){const t=await fresh('drive',deps);return formatDrive(await getJson(deps,driveListUrl(query),t.accessToken));}
export async function driveRead(fileId:string,deps:ConnectorDeps=real){const t=await fresh('drive',deps);const res=await deps.fetchFn(driveReadUrl(fileId),{headers:{authorization:`Bearer ${t.accessToken}`}});
 if(!res.ok)throw new Error(`Drive read failed (${res.status})`);const text=(await res.text()).slice(0,20000);return `drive_read · selected file text (redacted, capped):\n${text.replace(/Bearer\s+\S+/g,'Bearer [redacted]')}`;}
export async function githubDeviceStart(clientId:string,deps:ConnectorDeps=real){
 if(!validGithubClientId(clientId))throw new Error('That does not look like a GitHub OAuth client ID');
 if(!vaultSession.unlocked)throw new Error('Unlock the vault first; tokens are stored only there');
 const j=await post(deps,GITHUB_DEVICE_CODE,new URLSearchParams({client_id:clientId.trim(),scope:GITHUB_SCOPES.join(' ')})) as Record<string,unknown>;
 if(!j.device_code||!j.user_code)throw new Error('GitHub device flow unavailable; enable Device Flow on your OAuth app');
 await setConnectorClientId('github',clientId);
 return{deviceCode:String(j.device_code),userCode:String(j.user_code),verificationUri:String(j.verification_uri??'https://github.com/login/device'),interval:Number(j.interval)||5};
}
export async function githubDevicePoll(deviceCode:string,deps:ConnectorDeps=real){
 const clientId=await getConnectorClientId('github');if(!clientId)throw new Error('GitHub is not configured');
 const j=await post(deps,GITHUB_ACCESS_TOKEN,new URLSearchParams({client_id:clientId,device_code:deviceCode,grant_type:'urn:ietf:params:oauth:grant-type:device_code'})) as Record<string,unknown>;
 if(j.error==='authorization_pending'||j.error==='slow_down')return{pending:true};
 if(j.error)throw new Error(`GitHub sign-in failed (${j.error})`);
 await writeConnectorTokens('github',parseOAuthTokens(j,GITHUB_SCOPES));return{pending:false};
}
export async function githubRepo(owner:string,repo:string,deps:ConnectorDeps=real){
 if(!(await connectorConnected('github')))throw new Error('GitHub is not connected (Settings → Data → Connectors)');
 if(!vaultSession.unlocked)throw new Error('Vault is locked; unlock it, then retry');
 const t=readConnectorTokens('github');if(!t)throw new Error('GitHub is not connected');
 const path=githubRepoPath(owner,repo);const j=await getJson(deps,`${GITHUB_API}/repos/${path}`,t.accessToken);
 let readme='';try{const res=await deps.fetchFn(`${GITHUB_API}/repos/${path}/readme`,{headers:{authorization:`Bearer ${t.accessToken}`,accept:'application/vnd.github.raw+json'}});if(res.ok)readme=(await res.text()).slice(0,8000);}catch{/* best effort */}
 return formatGithubRepo(j,readme);
}
