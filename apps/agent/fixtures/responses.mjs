// 合成 Responses SSE：按公开事件格式回放推理、正文、函数调用和最终用量；不访问网络。
export function responsesEvents({round=1,text=['人工响应'],reasoning=[],call,usage,
  status='completed',reason='max_output_tokens',reasoningFormat='text'}={}) {
  const output=[],events=[],id='resp_fixture_'+round;
  const emit=(type,fields)=>events.push({type,sequence_number:events.length,...fields});
  emit('response.created',{response:{id,object:'response',status:'in_progress',output:[]}});
  if(reasoning.length) {
    const item={id:'rs_fixture_'+round,type:'reasoning',summary:[],content:[]},index=output.length;
    emit('response.output_item.added',{output_index:index,item:{...item}});
    for(const delta of reasoning)emit('response.reasoning_'+(reasoningFormat==='summary'?'summary_':'')+'text.delta',
      {output_index:index,item_id:item.id,content_index:0,summary_index:0,delta});
    if(reasoningFormat==='summary')item.summary=[{type:'summary_text',text:reasoning.join('')}];
    else item.content=[{type:'reasoning_text',text:reasoning.join('')}];
    emit('response.output_item.done',{output_index:index,item});output.push(item);
  }
  if(call) {
    const item={id:'fc_fixture_'+round,type:'function_call',call_id:call.id??'fixture-call',name:call.name,arguments:'',status:'in_progress'},index=output.length;
    emit('response.output_item.added',{output_index:index,item:{...item}});
    for(const delta of call.arguments)emit('response.function_call_arguments.delta',{output_index:index,item_id:item.id,delta});
    item.arguments=call.arguments.join('');item.status='completed';
    emit('response.function_call_arguments.done',{output_index:index,item_id:item.id,arguments:item.arguments});
    emit('response.output_item.done',{output_index:index,item});output.push(item);
  } else if(text.length) {
    const item={id:'msg_fixture_'+round,type:'message',role:'assistant',status:'in_progress',content:[]},index=output.length;
    emit('response.output_item.added',{output_index:index,item:{...item}});
    emit('response.content_part.added',{output_index:index,item_id:item.id,content_index:0,part:{type:'output_text',text:'',annotations:[]}});
    for(const delta of text)emit('response.output_text.delta',{output_index:index,item_id:item.id,content_index:0,delta});
    item.content=[{type:'output_text',text:text.join(''),annotations:[]}];item.status='completed';
    emit('response.output_item.done',{output_index:index,item});output.push(item);
  }
  const response={id,object:'response',status,output,...(usage?{usage}:{}),
    ...(status==='incomplete'?{incomplete_details:{reason}}:{}),
    ...(status==='failed'?{error:{code:'fixture_failure',message:'合成提供方失败'}}:{})};
  emit('response.'+status,{response});
  return events;
}

export function responsesSse(options) {
  return responsesEvents(options).map(event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n').join('');
}
