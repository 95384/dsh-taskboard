// Isolated integration fixture for official DSH 0.4.0-rc.1. This adapter has
// no credentials, no network methods, no external model or provider requests.
// It records only the synthetic model, effort and task title/request marker
// from this disposable test, then emits official DSH StreamChunk frames.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { LlmAdapter } = await import(pathToFileURL(process.env.STUDIO_TEST_LLM_MODULE).href);
export const name='studio-fixture-local-llm';
export const inject=['llm','workspaceRegistry','sessions'];
const provider='studio-local-fixture';
const models=['fixture-success','fixture-failure','fixture-waiting'];
const reasoning={efforts:[{id:'fixture-quick',name:'Fixture quick'},{id:'fixture-deep',name:'Fixture deep'}],defaultEffort:'fixture-quick'};
class LocalFixture extends LlmAdapter {
  providerInfo(id){return {id,name:'Local test provider (no network)'};}
  async listModels(p){return models.map(id=>({provider:p,id,name:id}));}
  async resolveModel(p,id){
    if(!models.includes(id))throw Error('No such fixture model');
    return {provider:p,id,name:id,reasoning,context:{contextWindow:131072},defaultMaxTokens:4096,inputModalities:['text']};
  }
  async *stream(options){
    options.signal?.throwIfAborted();
    const task=options.messages.flatMap(m=>Array.isArray(m.content)?m.content:[])
      .filter(p=>p?.type==='text' && p.text?.includes('任务编号：')).map(p=>p.text).at(-1);
    const title=task?.match(/任务标题：([^\n]+)/)?.[1] ?? null;
    const card=task?.match(/任务编号：([^\n]+)/)?.[1] ?? null;
    appendFileSync(process.env.STUDIO_TEST_CALL_LOG,JSON.stringify({
      provider:options.provider,model:options.model,effort:options.reasoningEffort,sessionId:options.sessionId,
      purpose:options.purpose??null,card,title,
    })+'\n');
    if(options.model==='fixture-failure'){
      yield {type:'finish',reason:{kind:'error',failure:{code:'INVALID_REQUEST',message:'Synthetic request failure'}}};return;
    }
    if(options.model==='fixture-waiting' && title){
      if(!options.messages.some(m=>m.role==='tool' || m.role==='toolResult')){
        const id='fixture-tool-1',tool='ask_user_question';
        if(!options.tools?.some(t=>t.name===tool))throw Error('Official ask-user tool unavailable for waiting test');
        const argumentsText=JSON.stringify({questions:[{id:'fixture-q',question:'本地测试：请选择一个选项',options:[{label:'继续'}]}]});
        yield {type:'block-start',index:0,blockType:'tool-call'};
        yield {type:'tool-call-delta',index:0,id,name:tool,argumentsDelta:argumentsText};
        yield {type:'block-end',index:0,block:{type:'tool-call',id,name:tool,arguments:argumentsText}};
        yield {type:'finish',reason:{kind:'tool-calls'}};return;
      }
    }
    const text='Local fixture completed the requested task. No external network was used.';
    yield {type:'block-start',index:0,blockType:'text'};
    yield {type:'text-delta',index:0,text};
    yield {type:'block-end',index:0,block:{type:'text',text}};
    yield {type:'usage',usage:{inputTokens:1,outputTokens:1}};
    yield {type:'finish',reason:{kind:'stop'}};
  }
}
export async function apply(ctx){
  if(!process.env.STUDIO_TEST_CALL_LOG || !process.env.STUDIO_TEST_LLM_MODULE)throw Error('Test-only fixture requires explicit isolated environment');
  ctx.llm.registerAdapter([provider],new LocalFixture());
  await ctx.workspaceRegistry.initializeDefault(async()=>process.cwd());
}
