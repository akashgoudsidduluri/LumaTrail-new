
// Pure connector API shaping: Gmail metadata, Drive metadata/selected-read,
// GitHub repo read. Redaction here is the model boundary: bodies, tokens,
// download links and owner emails never survive parsing.
import { redactText } from './redaction';
export const GMAIL_SCOPE='https://www.googleapis.com/auth/gmail.metadata';
export const DRIVE_SCOPES=['https://www.googleapis.com/auth/drive.metadata.readonly','https://www.googleapis.com/auth/drive.readonly'] as const;
export const GITHUB_SCOPES=['read:user'] as const;
export const GITHUB_DEVICE_CODE='https://github.com/login/device/code';
export const GITHUB_ACCESS_TOKEN='https://github.com/login/oauth/access_token';
export const GITHUB_API='https://api.github.com';
export interface OAuthTokens{accessToken:string;refreshToken?:string;expiresAt:number;scope:string}
export function parseOAuthTokens(json:unknown,required:readonly string[],now=Date.now(),priorRefresh?:string):OAuthTokens{
 const j=json as Record<string,unknown>;
 if(typeof j.access_token!=='string'||!j.access_token)throw new Error('OAuth token response had no access token');
 const scope=typeof j.scope==='string'?j.scope:required.join(' ');
 const granted=scope.split(/[ ,]+/).filter(Boolean);
 if(!required.every(s=>granted.includes(s)))throw new Error(`Granted scope differs from requested (${required.join(', ')}); refusing`);
 return{accessToken:j.access_token,refreshToken:typeof j.refresh_token==='string'&&j.refresh_token?j.refresh_token:priorRefresh,expiresAt:now+(typeof j.expires_in==='number'?j.expires_in:3600)*1000,scope};
}
const clean=(v:unknown,max=300)=>redactText(String(v??'')).text.replace(/\s+/g,' ').trim().slice(0,max);
export function gmailListUrl(q:string,max=10){const u=new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');u.searchParams.set('q',q.slice(0,500));u.searchParams.set('maxResults',String(Math.min(20,Math.max(1,max))));return u.toString();}
export function gmailMetaUrl(id:string){if(!/^[A-Za-z0-9_-]+$/.test(id))throw new Error('invalid message id');return `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;}
export function formatGmail(messages:unknown[]):string{
 if(!messages.length)return 'gmail_search · no messages matched.';
 const lines=messages.slice(0,20).map((m,i)=>{const j=m as Record<string,unknown>;const payload=j.payload as Record<string,unknown>|undefined;const h=Object.fromEntries(((payload?.headers as Record<string,unknown>[]|undefined)??[]).map(x=>[String(x.name).toLowerCase(),x.value]));
  return `${i+1}. ${clean(h.date,60)} · ${clean(h.from,120)} · ${clean(h.subject,200)||'(no subject)'} · ${clean(j.snippet,240)}`;});
 return `gmail_search · ${lines.length} metadata result(s) (no bodies):\n${lines.join('\n')}`;
}
export function driveListUrl(q:string){const u=new URL('https://www.googleapis.com/drive/v3/files');const safe=q.replace(/['\\]/g,' ').slice(0,200);u.searchParams.set('q',`name contains '${safe}' and trashed=false`);u.searchParams.set('fields','files(id,name,mimeType,modifiedTime,size)');u.searchParams.set('pageSize','20');return u.toString();}
export function formatDrive(json:unknown):string{const files=(((json as Record<string,unknown>)?.files as Record<string,unknown>[]|undefined)??[]);if(!files.length)return 'drive_search · no files matched.';
 return `drive_search · ${files.length} file(s):\n`+files.slice(0,20).map((f,i)=>`${i+1}. ${clean(f.name,200)} · ${clean(f.mimeType,100)} · modified ${clean(f.modifiedTime,40)} · id ${clean(f.id,100)}`).join('\n');}
export function driveReadUrl(id:string){if(!/^[A-Za-z0-9_-]+$/.test(id))throw new Error('invalid file id');return `https://www.googleapis.com/drive/v3/files/${id}?alt=media`;}
export function githubRepoPath(owner:string,repo:string){if(!/^[A-Za-z0-9_.-]+$/.test(owner)||!/^[A-Za-z0-9_.-]+$/.test(repo))throw new Error('owner/repo must be plain GitHub names');return `${owner}/${repo}`;}
export function formatGithubRepo(json:unknown,readme=''):string{const j=json as Record<string,unknown>;
 return `github_repo · ${clean(j.full_name,160)} · ${j.private?'private':'public'} · stars ${Number(j.stargazers_count)||0} · default ${clean(j.default_branch,80)}\n${clean(j.description,400)}\nUpdated ${clean(j.updated_at,40)}${readme?`\nREADME excerpt:\n${clean(readme,4000)}`:''}`;}
export function validGithubClientId(id:string){return /^[A-Za-z0-9_-]{8,64}$/.test(id.trim());}
