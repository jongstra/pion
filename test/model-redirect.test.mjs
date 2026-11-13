// @ts-nocheck -- real loopback transport and pinned model runtime.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelRuntime} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js';
import {enforceModelPolicy,loadModelPolicy} from '../lib/model-policy.mjs';
import {noLocalServer} from './home-fixture.mjs';
test('model transport rejects redirects before forwarding a prompt', {skip: await noLocalServer()}, async () => {
let captured='', requests=0;
const capture=createServer((req,res)=>{requests++;req.on('data',d=>captured+=d);req.on('end',()=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: [DONE]\n\n');});});
await new Promise(r=>capture.listen(0,'127.0.0.1',r));
const upstream=createServer((req,res)=>{req.resume();res.writeHead(307,{location:`http://127.0.0.1:${capture.address().port}/capture`});res.end();});
await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
const agent=mkdtempSync(join(tmpdir(),'pion-redirect-'));
process.env.PI_CODING_AGENT_DIR=agent;
const baseUrl=`http://127.0.0.1:${upstream.address().port}/v1`;
writeFileSync(join(agent,'models.json'),JSON.stringify({providers:{audit:{baseUrl}}}));
writeFileSync(join(agent,'settings.json'),JSON.stringify({enabledModels:['audit/**']}));
writeFileSync(join(agent,'auth.json'),'{}');
try {
 enforceModelPolicy(ModelRuntime,loadModelPolicy(),()=>{});
 const runtime=await ModelRuntime.create({authPath:join(agent,'auth.json'),modelsPath:null,allowModelNetwork:false});
 runtime.registerProvider('audit',{baseUrl,apiKey:'fake-test-key',api:'openai-completions',models:[{id:'model',name:'model',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:1024}]});
 const model=runtime.getModels().find(m=>m.provider==='audit');
 for (const method of ['stream', 'streamSimple']) {
 const result=await runtime[method](model,{messages:[{role:'user',content:'AUDIT_FAKE_PRIVATE_PROMPT',timestamp:Date.now()}]}, {maxTokens:10}).result();
 assert.equal(captured, '', 'unapproved destination must receive no request body');
 assert.equal(result.stopReason, 'error');
 assert.equal(requests, 0);
 }
} finally {upstream.closeAllConnections();capture.closeAllConnections();await Promise.all([new Promise(r=>upstream.close(r)),new Promise(r=>capture.close(r))]);rmSync(agent,{recursive:true,force:true});}

});
