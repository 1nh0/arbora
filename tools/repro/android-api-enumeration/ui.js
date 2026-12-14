'use strict';
document.getElementById('collect').onclick=async()=>{
  const button=document.getElementById('collect');button.disabled=true;
  try{
    const report=await EnumerationRepro.collect(chrome,{
      nativeCount:Number(document.getElementById('native').value),
      browserVersion:document.getElementById('browser').value,
      stage:document.getElementById('stage').value});
    document.getElementById('result').textContent=JSON.stringify(report,null,2);
  }finally{button.disabled=false;}
};
