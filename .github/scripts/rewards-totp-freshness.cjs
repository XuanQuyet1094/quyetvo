'use strict';
const fs=require('node:fs'),path=require('node:path');
const helper="export async function waitForFreshTotp(\n    wait: (ms: number) => Promise<unknown>,\n    now: () => number = Date.now\n): Promise<void> {\n    const remaining = 30000 - (now() % 30000)\n    if (remaining < 5000) {\n        await wait(remaining + 100)\n        if (30000 - (now() % 30000) < 5000) {\n            throw new Error('TOTP freshness window unavailable')\n        }\n    }\n}\n";
function extendConfirmation(source){
 const start=source.indexOf('private async confirmAdvance(');
 if(start<0)return source; // Partial test fixtures have no confirmation method.
 const end=source.indexOf('\n    }',start);
 const before='{ timeout: 10000, polling: 100 }';
 const after='{ timeout: 30000, polling: 100 }';
 const method=source.slice(start,end);
 if(end<0 || method.split(before).length+method.split(after).length!==3)
   throw new Error('Unsupported TOTP confirmation timeout');
 return source.slice(0,start)+method.replace(before,after)+source.slice(end);
}
function extendFillTimeout(source){
 const before='await visibleInput.fill(code, { timeout: 5000 })';
 const after='await visibleInput.fill(code, { timeout: 15000 })';
 if(!source.includes('private async fillCode('))return source;
 if(source.split(before).length+source.split(after).length!==3)
   throw new Error('Unsupported TOTP input timeout');
 return source.replace(before,after);
}
function patch(root){
 const file=path.join(root,'src/browser/auth/methods/Totp2FALogin.ts');
 const target="                const code = this.generateTotpCode(totpSecret)";
 const injected="                this.generateTotpCode(totpSecret) // Reject invalid setup keys before waiting.\n"+
 "                await waitForFreshTotp(ms => this.bot.utils.wait(ms))\n"+target;
 let source=fs.readFileSync(file,'utf8');
 if(source.includes(injected)){
   if(!source.includes("import { waitForFreshTotp } from './TotpFreshness'"))throw new Error('Incomplete TOTP freshness patch');
 }else{
   if(source.split(target).length!==2)throw new Error('Unsupported TOTP source; refusing broad replacement');
   source="import { waitForFreshTotp } from './TotpFreshness'\n"+source.replace(target,injected);
 }
 fs.writeFileSync(path.join(root,'src/browser/auth/methods/TotpFreshness.ts'),helper);
 source=extendFillTimeout(source);
 fs.writeFileSync(file,extendConfirmation(source));
}
module.exports={patch,helper};
