
import { describe, expect, it } from 'vitest';
import { DRIVE_SCOPES, GMAIL_SCOPE, formatDrive, formatGithubRepo, formatGmail, githubRepoPath, parseOAuthTokens } from '../connector-apis';
import { connectorById, connectorGrantCovers } from '../connectors';
describe('connectors gmail/drive/github',()=>{
 it('registry available least scopes',()=>{expect(connectorById('gmail')?.scopes).toEqual([GMAIL_SCOPE]);expect(connectorById('drive')?.scopes).toEqual([...DRIVE_SCOPES]);expect(connectorById('github')?.scopes).toEqual(['read:user']);});
 it('scope widening refused',()=>{expect(()=>parseOAuthTokens({access_token:'x',scope:'https://www.googleapis.com/auth/gmail.send'},[GMAIL_SCOPE])).toThrow();});
 it('gmail metadata only redacted',()=>{const out=formatGmail([{snippet:'call 9876543210',payload:{headers:[{name:'Subject',value:'Hi'},{name:'From',value:'a@b.com'},{name:'Date',value:'today'}],body:{data:'SECRET_BODY'}}}]);
  expect(out).toContain('Hi');expect(out).not.toContain('SECRET_BODY');expect(out).not.toContain('9876543210');});
 it('drive/github shaping',()=>{expect(formatDrive({files:[{id:'f1',name:'Doc',mimeType:'text/plain',modifiedTime:'now',webContentLink:'https://secret'}]})).not.toContain('secret');
  expect(formatGithubRepo({full_name:'a/b',private:false,stargazers_count:3,default_branch:'main',description:'x',updated_at:'now',owner:{email:'a@b.com'}},'README')).not.toContain('a@b.com');
  expect(()=>githubRepoPath('../x','y')).toThrow();});
 it('grant exact connector/scopes',()=>{const now=Date.now();const g={connectorId:'gmail' as const,scopes:[GMAIL_SCOPE],decidedAt:now,expiresAt:now+1000};
  expect(connectorGrantCovers(g,'gmail',[GMAIL_SCOPE],now)).toBe(true);expect(connectorGrantCovers(g,'drive',[...DRIVE_SCOPES],now)).toBe(false);});
});
