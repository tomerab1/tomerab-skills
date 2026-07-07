// Builders for JS injected via Runtime.evaluate to walk the React fiber tree and
// reach component props + hook/context state that global `eval` can't otherwise see
// (Zustand/Jotai/Context state lives in hook closures, not on globalThis). Used by the
// CLI `fiber` command. Every expression is self-contained and guarded.

const HEAD = `
  var h=globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  if(!h||!h.getFiberRoots) return {err:'no react-devtools hook (is this a dev build?)'};
  var rids=h.renderers?Array.from(h.renderers.keys()):[1], count=0;
  function nameOf(f){ return (f.type&&(f.type.displayName||f.type.name))||''; }
  function roots(cb){ for(var k=0;k<rids.length;k++){ var rs; try{rs=h.getFiberRoots(rids[k]);}catch(e){continue;} if(!rs)continue;
    rs.forEach(function(root){ var st=[root.current]; while(st.length){ if(count++>150000) return; var f=st.pop(); if(!f) continue; cb(f); if(f.child) st.push(f.child); if(f.sibling) st.push(f.sibling); } }); } }`;

/** List components whose name matches a regex, with their prop keys + hook-state shapes. */
export function findExpr(regexSrc) {
  return `(function(){${HEAD}
    var re=new RegExp(${JSON.stringify(regexSrc)},'i'), out=[];
    roots(function(f){ var nm=nameOf(f); if(!nm||!re.test(nm)) return;
      var hooks=[], hk=f.memoizedState, i=0;
      while(hk && i++<25){ var ms=hk.memoizedState; if(ms&&typeof ms==='object'){ try{hooks.push(Object.keys(ms).slice(0,12));}catch(e){} } hk=hk.next; }
      out.push({name:nm, props:f.memoizedProps?Object.keys(f.memoizedProps).slice(0,15):[], hookKeys:hooks.slice(0,8)});
    });
    return {fibersScanned:count, matches:out.slice(0,40)};
  })()`;
}

/** Extract a prop (dot-path) from the first component matching a name regex, as pretty JSON. */
export function propExpr(regexSrc, dotPath) {
  return `(function(){${HEAD}
    var re=new RegExp(${JSON.stringify(regexSrc)},'i'), val, found=false;
    roots(function(f){ if(found||!f.memoizedProps) return; var nm=nameOf(f); if(!nm||!re.test(nm)) return;
      var v=f.memoizedProps, path=${JSON.stringify(dotPath)}.split('.').filter(Boolean);
      for(var i=0;i<path.length;i++){ if(v==null) return; v=v[path[i]]; }
      if(v!==undefined){ val=v; found=true; }
    });
    if(!found) return {err:'no component matching /'+${JSON.stringify(regexSrc)}+'/i with that prop path'};
    globalThis.__fiber=val;
    try{ return JSON.stringify(val,null,2); }catch(e){ return {err:'value is not JSON-serializable: '+e.message}; }
  })()`;
}

/** Resolve the current active screen from React Navigation state (deepest focused route). */
export function routeExpr() {
  return `(function(){${HEAD}
    var navs=[], seen=new Set();
    function looksNav(v){ return v&&typeof v==='object'&&Array.isArray(v.routes)&&typeof v.index==='number'&&v.routes[0]&&v.routes[0].name; }
    roots(function(f){ var p=f.memoizedProps; if(p&&looksNav(p.value)&&!seen.has(p.value)){seen.add(p.value);navs.push(p.value);}
      var hk=f.memoizedState,i=0; while(hk&&i++<40){ if(looksNav(hk.memoizedState)&&!seen.has(hk.memoizedState)){seen.add(hk.memoizedState);navs.push(hk.memoizedState);} hk=hk.next; } });
    function walk(s){ var path=[],g=0; while(s&&Array.isArray(s.routes)&&g++<25){ var idx=s.index!=null?s.index:s.routes.length-1; var r=s.routes[idx]; if(!r)break; path.push({name:r.name, params:r.params&&Object.keys(r.params).length?r.params:undefined}); s=r.state; } return path; }
    var best=[]; navs.forEach(function(n){ var p=walk(n); if(p.length>best.length) best=p; });
    if(!best.length) return {err:'navigation state not found'};
    var leaf=best[best.length-1];
    return {screen: best.map(function(x){return x.name;}).join('/'), leaf: leaf.name, params: leaf.params||{}, stack: best};
  })()`;
}

/** Find state objects (props.value / hook states) whose JSON contains a value, report where. */
export function grepExpr(value) {
  return `(function(){${HEAD}
    var needle=${JSON.stringify(value)}, out=[], seen=new Set();
    function probe(v, where){ if(out.length>=8||!v||typeof v!=='object'||seen.has(v))return; seen.add(v);
      var s; try{s=JSON.stringify(v);}catch(e){return;} if(s&&s.length<80000&&s.indexOf(needle)!==-1) out.push({where:where, keys:Object.keys(v).slice(0,30)}); }
    roots(function(f){ var nm=nameOf(f)||'?'; if(f.memoizedProps) probe(f.memoizedProps.value,'ctx:'+nm);
      var hk=f.memoizedState,i=0; while(hk&&i++<40){ probe(hk.memoizedState,'hook:'+nm); hk=hk.next; } });
    return {fibersScanned:count, matches:out};
  })()`;
}
