// The JavaScript injected into the app's Hermes runtime to tap WebSocket / socket.io
// frames. Kept as strings here (not imported modules) because it is delivered via
// `Runtime.evaluate` over CDP and runs in the app's global scope, not ours.
//
// How it captures:
//   - patches WebSocket.prototype.send  → OUTGOING frames on EVERY socket, and ADOPTS
//     a pre-existing socket (opened before the tap) on its next send, attaching
//     incoming/close listeners and grabbing its url.
//   - wraps the global WebSocket constructor → full capture for sockets opened later.
//
// Delivery of captured frames to the connector is either:
//   - real-time push, if the connector registered a Runtime binding (a global fn), or
//   - a bounded ring buffer the connector drains on an interval (fallback).
// The shim uses one XOR the other per frame, so frames are never double-counted.
//
// VERSIONED + self-upgrading: injecting a newer shim into a runtime that still holds
// an older one tears the old one down first (preserving its queue + id counter), so
// iterating on this file never leaves a stale shim pinned in the app.

export const TAP_VERSION = 3;

/** Build the injection expression. `bind` is the global binding fn name, or '' for buffer-only. */
export function makeShim(bind = '') {
  return `(function(){try{
  var g=globalThis, V=${TAP_VERSION}, BIND=${JSON.stringify(bind)};
  var old=g.__wsTap;
  if(old&&old.installed&&old.v===V&&old.bind===BIND)return 'already@'+V;
  var q=[], idc=0;
  if(old){ q=old.q||[]; idc=old.idc||0;
    if(old.OrigWS){ g.WebSocket=old.OrigWS;
      if(old.OrigWS.prototype.__tapSend){ old.OrigWS.prototype.send=old.OrigWS.prototype.__tapSend; try{delete old.OrigWS.prototype.__tapSend;}catch(e){} } }
    old.installed=false; }
  var OrigWS=g.WebSocket; if(!OrigWS)return 'no-WebSocket';
  var tap=g.__wsTap={v:V,bind:BIND,q:q,max:5000,idc:idc,installed:true,OrigWS:OrigWS};
  tap.emit=function(frame){
    var fn=BIND&&g[BIND];
    if(typeof fn==='function'){ try{fn(JSON.stringify(frame));return;}catch(e){} }
    tap.q.push(frame); if(tap.q.length>tap.max)tap.q.splice(0,tap.q.length-tap.max);
  };
  tap.push=function(dir,ws,data){try{
    var kind='text',text;
    if(typeof data==='string')text=data;
    else if(data==null)text=String(data);
    else if(typeof data.byteLength==='number'){kind='binary';text='<binary '+data.byteLength+'B>';}
    else if(data&&data.size!==undefined&&data.type!==undefined){kind='blob';text='<blob '+data.size+'B>';}
    else{try{text=String(data);}catch(e){text='<unserializable>';}}
    if(text&&text.length>8192)text=text.slice(0,8192)+'…(+'+(text.length-8192)+'B)';
    tap.emit({t:Date.now(),dir:dir,id:ws&&ws.__wsId,url:ws&&ws.__wsUrl,kind:kind,data:text});
  }catch(e){}};
  tap.watch=function(ws){
    try{ws.addEventListener('message',function(e){try{g.__wsTap.push('down',ws,e&&e.data);}catch(_){}});}catch(e){}
    try{ws.addEventListener('close',function(e){try{g.__wsTap.push('close',ws,'code='+(e&&e.code));}catch(_){}});}catch(e){}
    try{ws.addEventListener('error',function(e){try{g.__wsTap.push('error',ws,(e&&(e.message||e.reason))||'error');}catch(_){}});}catch(e){}
  };
  var os=OrigWS.prototype.send; OrigWS.prototype.__tapSend=os;
  OrigWS.prototype.send=function(data){try{var self=this;
    if(!self.__wsId){ self.__wsId=++g.__wsTap.idc; try{self.__wsUrl=self.url||self._url;}catch(e){}
      g.__wsTap.watch(self); g.__wsTap.push('adopt',self,'adopted pre-existing socket'); }
    g.__wsTap.push('up',self,data);
  }catch(e){}return os.apply(this,arguments);};
  function TappedWS(){var ws=Reflect.construct(OrigWS,[].slice.call(arguments));
    try{ws.__wsId=++g.__wsTap.idc; ws.__wsUrl=arguments[0]; g.__wsTap.push('open',ws,'connect'); g.__wsTap.watch(ws);}catch(e){}
    return ws;}
  TappedWS.prototype=OrigWS.prototype;
  ['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){TappedWS[k]=OrigWS[k];});
  tap.TappedWS=TappedWS; g.WebSocket=TappedWS; return 'installed@'+V+(BIND?(' push='+BIND):' (buffered)');
}catch(e){return 'shim-error: '+(e&&e.message);}})()`;
}

/** Drain and clear the fallback ring buffer, returned as a JSON string. */
export const DRAIN = `JSON.stringify((globalThis.__wsTap&&globalThis.__wsTap.q.length)?globalThis.__wsTap.q.splice(0,globalThis.__wsTap.q.length):[])`;

/** Restore the app's original WebSocket and stop capturing. */
export const TEARDOWN = `(function(){try{
  var g=globalThis,t=g.__wsTap; if(!t||!t.installed)return 'not-installed';
  if(t.OrigWS){g.WebSocket=t.OrigWS; if(t.OrigWS.prototype.__tapSend){t.OrigWS.prototype.send=t.OrigWS.prototype.__tapSend; try{delete t.OrigWS.prototype.__tapSend;}catch(e){}}}
  t.installed=false; t.q=[]; return 'removed';
}catch(e){return 'teardown-error: '+(e&&e.message);}})()`;

/** Live one-line status of the injected tap. */
export const TAP_STATUS = `(globalThis.__wsTap&&globalThis.__wsTap.installed)?('installed@'+(globalThis.__wsTap.v||1)+(globalThis.__wsTap.bind?(' push'):' buffered')+' q='+globalThis.__wsTap.q.length+' sockets='+(globalThis.__wsTap.idc||0)):'not-installed'`;
