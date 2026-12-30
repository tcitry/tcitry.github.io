// This function is bundled only into the disposable workerd entry. Let the
// real model adapter, tool loop and R2 checks handle the synthetic SSE input.
export function rehearsalModel() {
  let failed=false;
  globalThis.inference=[];
  globalThis.fetch=async(url,init)=>{
    if(url==='https://fixture.search.ai.cloudflare.com/search') {
      if(new Headers(init.headers).has('authorization')) throw Error('PRIVATE_SEARCH');
      const item={key:'tcitry-blog/articles/'+'a'.repeat(64)+'.md',metadata:{
        content_hash:'b'.repeat(64),canonical_url:'https://yindongliang.com/docs/example/',source_kind:'author',
      }};
      return Response.json({success:true,result:{chunks:[{score:0.9,text:'公开语料样例',item}]}});
    }
    if(!String(url).endsWith('/ai/v1/chat/completions')) throw Error('UNEXPECTED_EGRESS');
    const messages=JSON.parse(init.body).messages;
    const tool=messages.at(-1).role==='tool';
    const question=messages.findLast(m=>m.role==='user').content;
    globalThis.inference.push(messages);
    const encode=new TextEncoder();
    const frame=(delta,finish_reason=null)=>encode.encode('data: '+JSON.stringify({
      id:'local',object:'chat.completion.chunk',created:1,model:'mock',
      choices:[{index:0,delta,finish_reason}],
    })+'\n\n');
    const headers={'content-type':'text/event-stream'};
    if (question.includes('重试演练') && !failed) {
      failed=true;
      return new Response('unavailable',{status:503});
    }
    const stop=question.includes('手动停止');
    const body=new ReadableStream({
      async start(sink) {
        if (stop) {
          sink.enqueue(frame({role:'assistant',content:'保留这段部分回答'}));
          await new Promise(resolve=>setTimeout(resolve,6000));
          if (init.signal.aborted) return;
          sink.enqueue(frame({content:'不应显示'},'stop'));
        } else if (!tool) {
          sink.enqueue(frame({role:'assistant',tool_calls:[{index:0,id:'call',type:'function',
            function:{name:'search_blog',arguments:JSON.stringify({query:'公开文章'})}}]}));
          sink.enqueue(frame({},'tool_calls'));
        } else {
          if(!JSON.parse(messages.at(-1).content).ok) throw Error('NO_RESULTS');
          sink.enqueue(frame({role:'assistant',content:'已查阅公开文章'}));
          await new Promise(resolve=>setTimeout(resolve,1100));
          sink.enqueue(frame({content:'，请参看 [1]'},'stop'));
        }
        sink.enqueue(encode.encode('data: [DONE]\n\n'));
        sink.close();
      },
    });
    return new Response(body,{headers});
  };
}
