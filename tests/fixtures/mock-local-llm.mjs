// Isolated integration fixture for official DSH 0.4.0-rc.1. This adapter has
// no credentials, no network methods, no external model or provider requests.
// It records only the synthetic model, effort and exact synthetic user text
// from this disposable test, then emits official DSH StreamChunk frames.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
    // Use only actual user-role input, never the system prompt or assistant
    // history. Titles are deliberately unique synthetic strings; find the last
    // matching user message even when a shared session contains earlier tasks.
    // Rework is identified by its own natural-language fixture feedback, not
    // an old title, board ID, or any extra marker supplied by the runtime.
    const task=options.messages.filter(m=>m.role==='user' && Array.isArray(m.content))
      .map(m=>({source:m.source,parts:m.content.filter(p=>p?.type==='text').map(p=>p.text),
        blockCount:m.content.length}))
      .map(m=>({...m,text:m.parts.join('')}))
      .filter(m=>/Fixture (?:success|drag|detail|failure|waits) [a-f0-9]{5}/u.test(m.text) ||
        /^\s*Please (?:revise the wording|tighten the conclusion|adjust the tone)/u.test(m.text)).at(-1);
    const title=task?.text.match(/Fixture (?:success|drag|detail|failure|waits) [a-f0-9]{5}/u)?.[0] ?? null;
    // A particular natural feedback message intentionally fails on its first
    // actual call. Retry succeeds only once that identical body has appeared
    // before in the same disposable official session, even after restart.
    const path=process.env.STUDIO_TEST_CALL_LOG;
    const failFeedback=/^\s*Please tighten the conclusion/u.test(task?.text??'') &&
      !(existsSync(path) && readFileSync(path,'utf8').split('\n').filter(Boolean).map(JSON.parse)
        .some(row=>row.purpose===null && row.sessionId===options.sessionId && row.userText===task?.text));
    appendFileSync(path,JSON.stringify({
      provider:options.provider,model:options.model,effort:options.reasoningEffort,sessionId:options.sessionId,
      purpose:options.purpose??null,title,userText:task?.text??null,textBlocks:task?.parts??[],
      blockCount:task?.blockCount??0,rpcId:task?.source?.rpcId??null,
    })+'\n');
    if(options.model==='fixture-failure' || failFeedback){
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
    const text=['## Local fixture delivered '+createHash('sha256').update(task?.text??'').digest('hex').slice(0,12)+'.',
      ...["", "**Verified result** and *important note* with `fixture()` inline code.", "", "- First item", "- Second item", "", "1. Ordered item", "2. Another ordered item", "", "> Fixture quote", "", "```text", "fixture code line", "```", "", "| Field | Value |", "| --- | --- |", "| Fixture | Passed |", "", "[C:\\Studio\\Fixture\\handoff.txt](file:///C:/Studio/Fixture/handoff.txt)", "", "[Safe docs](https://example.invalid/studio-docs)", "", "[Unsafe javascript](javascript:window.__studioMarkdownExecuted=true)", "", "[Relative file](./handoff.txt)", "", "![Remote fixture image](https://example.invalid/remote-fixture.png)", "", "<img src=\"https://example.invalid/unsafe-fixture.png\" onerror=\"window.__studioMarkdownExecuted=true\">", "", "<script>window.__studioMarkdownExecuted=true</script>"]].join('\n');
    // Ensure handoff extraction never copies hidden reasoning; result text is
    // deliberately unique to the task's exact prompt, even on rework/retry.
    const reasoningText='SYNTHETIC TEST REASONING MUST NOT APPEAR IN HANDOFF';
    yield {type:'block-start',index:0,blockType:'reasoning'};
    yield {type:'reasoning-delta',index:0,text:reasoningText};
    yield {type:'block-end',index:0,block:{type:'reasoning',text:reasoningText}};
    yield {type:'block-start',index:1,blockType:'text'};
    yield {type:'text-delta',index:1,text};
    yield {type:'block-end',index:1,block:{type:'text',text}};
    yield {type:'usage',usage:{inputTokens:1,outputTokens:1}};
    yield {type:'finish',reason:{kind:'stop'}};
  }
}
export async function apply(ctx){
  if(!process.env.STUDIO_TEST_CALL_LOG || !process.env.STUDIO_TEST_LLM_MODULE)throw Error('Test-only fixture requires explicit isolated environment');
  ctx.llm.registerAdapter([provider],new LocalFixture());
  await ctx.workspaceRegistry.initializeDefault(async()=>process.cwd());
}
