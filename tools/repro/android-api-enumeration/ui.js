'use strict';
const result=document.getElementById('result');
const copy=document.getElementById('copy');
const copyStatus=document.getElementById('copyStatus');
document.getElementById('collect').onclick=async()=>{
  const button=document.getElementById('collect');button.disabled=true;
  try{
    const report=await EnumerationRepro.collect(chrome,{
      nativeCount:Number(document.getElementById('native').value),
      browserVersion:document.getElementById('browser').value,
      stage:document.getElementById('stage').value});
    result.value=JSON.stringify(report,null,2);
    copy.disabled=false;copyStatus.textContent='';
  }finally{button.disabled=false;}
};
// The Clipboard API can be refused in an Android popup; fall back to selecting the text and copying it.
copy.onclick=async()=>{
  let copied=false;
  try{await navigator.clipboard.writeText(result.value);copied=true;}catch{}
  if(!copied){
    result.focus();result.select();result.setSelectionRange(0,result.value.length);
    try{copied=document.execCommand('copy');}catch{}
  }
  copyStatus.textContent=copied?'Copied.':'Copy failed: the text is selected, long-press it to copy.';
};
