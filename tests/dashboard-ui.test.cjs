'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const fixedNow = Date.parse('2026-11-04T04:00:00Z'); // Beijing: 2026-11-04 12:00.
const copy = value => JSON.parse(JSON.stringify(value));
const emptyReport = () => ({total_seconds:0,confirmed_seconds:0,pending_seconds:0,items:[],daily:[],sessions:[]});

// A small native-bridge/DOM boundary fixture: no browser, no duplicate chart math.
async function dashboard(report = emptyReport(), options = {}) {
  const nodes = new Map(), timers = [], windowEvents = new Map(), documentEvents = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, {
      id, value:'', dataset:{}, disabled:false, hidden:false, innerHTML:'', textContent:'',
      children:[], isConnected:true, tagName:'DIV', events:new Map(),
      addEventListener(name,handler){this.events.set(name,handler);},
      append(child){this.children.push(child);}, remove(){this.isConnected=false;},
      focus(){document.activeElement=this;}, closest(){return null;},
      querySelector(){return null;},querySelectorAll(){return [];},reportValidity(){return true;},
    });
    return nodes.get(id);
  }
  const document = {
    activeElement:null,
    querySelector(selector){return selector.startsWith('#')?node(selector.slice(1)):null;},
    querySelectorAll(){return [];},addEventListener(name,handler){documentEvents.set(name,handler);},
    createElement(tag){return {...node(`created-${nodes.size}`),tagName:tag.toUpperCase()};},
  };
  document.activeElement=node('body');
  const calls={getState:[],pause:[],manual:[],installed:0,saveApps:[],browse:0};
  const native={report,paused:false,apps:options.apps||[],installed:options.installed||[],beforeSave:null,saveError:null,listHook:null,browseResult:null};
  const bridge={
    async get_state(options){calls.getState.push(copy(options));return {version:'test',report:copy(native.report),config:{apps:copy(native.apps),websites:[],autostart:false},status:{paused:native.paused,idle_seconds:0,state:'untracked',current_name:'',browser_connected:false}};},
    async set_paused(value){calls.pause.push(value);native.paused=value;return {ok:true};},
    async add_manual(value){calls.manual.push(copy(value));return {ok:true};},
    async list_installed_apps(){calls.installed++;if(native.listHook)return native.listHook();return copy(native.installed);},
    async save_apps(apps){calls.saveApps.push(copy(apps));if(native.beforeSave)await native.beforeSave(apps);if(native.saveError)throw new Error(native.saveError);native.apps=copy(apps);return {ok:true};},
    async browse_app(){calls.browse++;return copy(native.browseResult);},
  };
  class FixedDate extends Date {
    constructor(...args){super(...(args.length?args:[fixedNow]));}
    static now(){return fixedNow;}
  }
  const window={addEventListener(name,handler){windowEvents.set(name,handler);},scrollTo(){},innerWidth:1200};
  const context=vm.createContext({document,window,location:{hash:'',search:''},navigator:{},URL,URLSearchParams,
    Intl,Date:FixedDate,console,atob:globalThis.atob, setTimeout(){return 0;},setInterval(callback){timers.push(callback);return timers.length;}});
  for (const filename of ['charts.js','app.js']) vm.runInContext(fs.readFileSync(path.join(__dirname,'..','web',filename),'utf8'),context,{filename});
  window.pywebview={api:bridge};
  await vm.runInContext('start()',context);
  async function action(name,data={}) {
    const button={dataset:{action:name,...data},disabled:false,isConnected:true};
    await vm.runInContext('runAction',context)(button);
    return button;
  }
  async function openRecords() {
    context.location.hash='#records';
    windowEvents.get('hashchange')();
    await new Promise(resolve=>setImmediate(resolve));
  }
  function input(id,value){const target=node(id);target.value=value;documentEvents.get('input')({target});}
  return {context,node,native,calls,action,openRecords,input,documentEvents,poll:()=>timers[0](),document};
}

for (const [name,start,end] of [
  ['invalid calendar date','2026-02-30','2026-11-04'],
  ['more than 366 inclusive days','2025-01-01','2026-11-04'],
  ['future end date','2026-11-01','2026-11-05'],
  ['reversed dates','2026-11-04','2026-11-01'],
]) {
  test(`${name} never reaches the native report API or replaces the applied range`,async()=>{
    const ui=await dashboard();
    await ui.action('range',{value:'custom'});
    ui.node('range-start').value='2026-11-01';ui.node('range-end').value='2026-11-04';
    await ui.action('apply-range');
    const applied=copy(ui.calls.getState.at(-1)),count=ui.calls.getState.length;
    ui.node('range-start').value=start;ui.node('range-end').value=end;
    await ui.action('apply-range');
    assert.equal(ui.calls.getState.length,count,'invalid input must not trigger a backend request');
    assert.equal(ui.node('pause-button').disabled,false,'validation must not disable pause control');
    assert.equal(vm.runInContext('appState.connected',ui.context),true,'validation is not a service failure');
    await ui.poll();
    assert.deepEqual(ui.calls.getState.at(-1),applied,'the next poll must still use the last applied dates');
    await ui.node('pause-button').events.get('click')({currentTarget:ui.node('pause-button')});
    assert.deepEqual(ui.calls.pause,[true],'the pause action remains functional after validation failure');
  });
}

test('the 366-day inclusive boundary is accepted without off-by-one rejection',async()=>{
  const ui=await dashboard();
  await ui.action('range',{value:'custom'});
  ui.node('range-start').value='2025-11-04';ui.node('range-end').value='2026-11-04';
  await ui.action('apply-range');
  assert.deepEqual(ui.calls.getState.at(-1),{range:'custom',start:'2025-11-04',end:'2026-11-04'});
});

test('a future manual date is rejected even when HTML form validation is bypassed',async()=>{
  const ui=await dashboard();
  ui.node('manual-date').value='2026-11-05';ui.node('manual-minutes').value='15';
  ui.node('manual-name').value='Future correction';ui.node('manual-category').value='research';
  await ui.action('save-manual');
  assert.equal(ui.calls.manual.length,0);
  assert.equal(vm.runInContext('appState.connected',ui.context),true);
});

function provisionalReport() {
  return {total_seconds:30,confirmed_seconds:0,pending_seconds:30,items:[],daily:[],sessions:[{
    id:'pending-0',source_id:'app:editor',name:'Provisional editor',kind:'app',category:'coding',
    seconds:30,start:fixedNow/1000-30,end:fixedNow/1000,manual:false,pending:true,
  }]};
}
test('records polling removes a rolled-back provisional session without navigation',async()=>{
  const ui=await dashboard(provisionalReport());
  await ui.openRecords();
  assert.match(ui.node('content').innerHTML,/Provisional editor/);
  assert.match(ui.node('content').innerHTML,/待确认/);
  ui.native.report=emptyReport();
  await ui.poll();
  assert.doesNotMatch(ui.node('content').innerHTML,/Provisional editor/);
  assert.match(ui.node('content').innerHTML,/暂无记录/);
});

test('records refresh waits for active editing and an open modal to finish',async()=>{
  const ui=await dashboard(provisionalReport());
  await ui.openRecords();
  ui.native.report=emptyReport();
  ui.document.activeElement={tagName:'INPUT',closest(){return null;}};
  await ui.poll();
  assert.match(ui.node('content').innerHTML,/Provisional editor/,'typing must not be interrupted');
  ui.document.activeElement=ui.node('body');ui.node('modal-root').children=[{}];
  await ui.poll();
  assert.match(ui.node('content').innerHTML,/Provisional editor/,'open modal must not be replaced by polling');
  ui.node('modal-root').children=[];
  await ui.poll();
  assert.doesNotMatch(ui.node('content').innerHTML,/Provisional editor/);
});

const pickerApp=(id,name,extra={})=>({id,name,path:`C:\\Apps\\${id}.exe`,exe:`${id}.exe`,category:'coding',enabled:false,suggested:false,...extra});
const onePixelPng='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lN8AAAAASUVORK5CYII=';

test('the application picker searches installed apps and adds one directly without checkbox confirmation',async()=>{
  const editor=pickerApp('editor','Example Editor',{suggested:true,icon:onePixelPng,sources:['start_menu']}),reader=pickerApp('reader','Book Reader',{category:'reading'});
  const ui=await dashboard(emptyReport(),{installed:[editor,reader]});
  await ui.action('open-app-picker');
  assert.equal(ui.calls.installed,1);
  assert.doesNotMatch(ui.node('modal-root').innerHTML,/type="checkbox"|添加所选/);
  assert.match(ui.node('app-picker-results').innerHTML,/Example Editor/);
  ui.input('app-picker-search','BOOK');
  assert.match(ui.node('app-picker-results').innerHTML,/Book Reader/);
  assert.doesNotMatch(ui.node('app-picker-results').innerHTML,/Example Editor/);
  ui.input('app-picker-search','');
  await ui.action('add-installed-app',{id:'editor'});
  assert.equal(ui.calls.saveApps.length,1);
  assert.equal(ui.calls.saveApps[0][0].enabled,true);
  assert.equal(ui.calls.saveApps[0][0].category,'coding');
  assert.ok(!Object.hasOwn(ui.calls.saveApps[0][0],'icon'),'icons are display-only data');
  assert.ok(!Object.hasOwn(ui.calls.saveApps[0][0],'sources'),'discovery metadata is not a setting');
  assert.match(ui.node('app-picker-results').innerHTML,/is-added/);
  assert.match(ui.node('app-picker-announcement').textContent,/已添加 Example Editor/);
  await ui.action('add-installed-app',{id:'editor'});
  assert.equal(ui.calls.saveApps.length,1,'duplicate click must not create a second write');
  await ui.action('picker-refresh');
  assert.match(ui.node('app-picker-results').innerHTML,/已添加到学习统计/,'reloaded inventory must retain added state');
});

test('recommended filtering retains suggested semantics and browser rows cannot be added',async()=>{
  const ui=await dashboard(emptyReport(),{installed:[pickerApp('editor','Editor',{suggested:true}),pickerApp('notes','Notes'),pickerApp('chrome','Google Chrome',{exe:'chrome.exe',is_browser:true})]});
  await ui.action('scan');
  assert.match(ui.node('app-picker-results').innerHTML,/Editor/);
  assert.doesNotMatch(ui.node('app-picker-results').innerHTML,/Notes/);
  await ui.action('picker-filter',{value:'all'});
  assert.match(ui.node('app-picker-results').innerHTML,/Google Chrome/);
  assert.match(ui.node('app-picker-results').innerHTML,/Chrome\/Edge 可统计白名单网站和已授权本地文件/);
  await ui.action('add-installed-app',{id:'chrome'});
  assert.equal(ui.calls.saveApps.length,0);
  await ui.action('browse-app');
  assert.equal(ui.calls.browse,1,'manual executable fallback remains available');
});

test('the full installed library retains browsers, components, unresolved products and shared executable rows',async()=>{
  const rows=[
    pickerApp('editor','Zulu Editor',{suggested:true}),
    pickerApp('product:edition','Alpha Edition',{path:'C:\\Apps\\editor.exe'}),
    {id:'package:chrome',name:'Browser App',path:'',exe:'',is_browser:true,trackable:false,manual_select:false},
    {id:'product:runtime',name:'Runtime Component',publisher:'Example Systems',version:'4.2',path:'',exe:'',trackable:false,manual_select:false,blocked_reason:'运行库组件没有独立的学习窗口'},
    {id:'package:unknown',name:'Unresolved Reader',path:'',exe:'',trackable:false,manual_select:true,blocked_reason:'未找到主程序，请手动选择 .exe'},
  ];
  const ui=await dashboard(emptyReport(),{installed:rows});await ui.action('open-app-picker');
  const html=ui.node('app-picker-results').innerHTML;
  for(const row of rows)assert.ok(html.includes(row.name),`${row.name} remains visible`);
  assert.equal(vm.runInContext('appPicker.apps.length',ui.context),5,'path-less and shared-path products are not dropped');
  assert.ok(html.indexOf('Alpha Edition')<html.indexOf('Zulu Editor'),'default order is alphabetical, not tracking eligibility');
  assert.match(html,/Example Systems · 4.2/);assert.match(html,/运行库组件没有独立的学习窗口/);
  assert.match(html,/data-action="resolve-installed-app" data-id="package:unknown"/);
  assert.match(html,/未支持/);assert.match(html,/不可计时/);assert.match(html,/选择程序/);
  assert.doesNotMatch(ui.node('modal-root').innerHTML,/点击图标或名称即可加入/,'blocked rows must not be advertised as one-click additions');
  for(const id of ['package:chrome','product:runtime','package:unknown'])await ui.action('add-installed-app',{id});
  assert.equal(ui.calls.saveApps.length,0,'blocked entries cannot bypass protection through action dispatch');
  await ui.action('resolve-installed-app',{id:'product:runtime'});
  await ui.action('resolve-installed-app',{id:'package:chrome'});
  assert.equal(ui.calls.browse,0,'browser and runtime entries cannot impersonate unresolved applications');
});

test('publisher and Windows Settings aliases are searchable without losing the input or focus',async()=>{
  const ui=await dashboard(emptyReport(),{installed:[pickerApp('notes','Short Name',{publisher:'Publisher Example',aliases:['Windows Settings Product Name'],version:'2.0'}),pickerApp('other','Another App')]});
  await ui.action('open-app-picker');const shell=ui.node('modal-root').innerHTML,input=ui.node('app-picker-search');input.tagName='INPUT';input.focus();
  for(const text of ['PUBLISHER EXAMPLE','settings product','notes.exe']){
    ui.input('app-picker-search',text);
    assert.match(ui.node('app-picker-results').innerHTML,/Short Name/);
    assert.doesNotMatch(ui.node('app-picker-results').innerHTML,/Another App/);
    assert.equal(ui.document.activeElement,input);assert.equal(ui.node('modal-root').innerHTML,shell,'search only replaces the results region');
  }
  await ui.poll();assert.equal(ui.document.activeElement,input);
});

test('large installed libraries render in batches while search always reaches all entries',async()=>{
  const installed=Array.from({length:1000},(_,index)=>pickerApp(`app-${index}`,`Application ${index}`));
  const ui=await dashboard(emptyReport(),{installed});await ui.action('open-app-picker');
  const rowCount=()=>[...ui.node('app-picker-results').innerHTML.matchAll(/class="app-picker-row/g)].length;
  assert.equal(vm.runInContext('appPicker.apps.length',ui.context),1000);
  assert.equal(rowCount(),80);assert.match(ui.node('app-picker-results').innerHTML,/已显示 80 \/ 1000 项/);
  assert.ok(ui.node('app-picker-results').innerHTML.indexOf('Application 2<')<ui.node('app-picker-results').innerHTML.indexOf('Application 10<'),'numeric names use natural order');
  const list=ui.node('app-picker-results'),input=ui.node('app-picker-search');input.focus();list.scrollHeight=8000;list.clientHeight=400;list.scrollTop=7500;
  list.events.get('scroll')();assert.equal(rowCount(),160);assert.equal(list.scrollTop,7500);assert.equal(ui.document.activeElement,input);
  await ui.action('picker-more');assert.equal(rowCount(),240,'keyboard fallback still adds the next batch');
  ui.input('app-picker-search','Application 999');assert.equal(rowCount(),1);assert.match(ui.node('app-picker-results').innerHTML,/Application 999/);
  ui.input('app-picker-search','');assert.equal(rowCount(),80,'new searches reset the batch size');
  for(let index=0;index<12;index++){list.scrollHeight=8000+index*8000;list.scrollTop=list.scrollHeight-500;list.events.get('scroll')();}
  assert.equal(rowCount(),1000);assert.doesNotMatch(ui.node('app-picker-results').innerHTML,/data-action="picker-more"/);
  for(let index=0;index<1000;index++)assert.ok(ui.node('app-picker-results').innerHTML.includes(`data-id="app-${index}"`),`entry ${index} is never lost`);
});

test('unsupported browsers remain visible without implying Chrome or Edge extension support',async()=>{
  const installed=[pickerApp('chrome','Google Chrome',{exe:'chrome.exe',is_browser:true,browser_supported:true}),pickerApp('firefox','Mozilla Firefox',{exe:'firefox.exe',is_browser:true,browser_supported:false}),{id:'package:edge',name:'Microsoft Edge',path:'',is_browser:true,browser_supported:true,trackable:false,manual_select:false}];
  const ui=await dashboard(emptyReport(),{installed});await ui.action('open-app-picker');
  ui.input('app-picker-search','Firefox');
  assert.match(ui.node('app-picker-results').innerHTML,/未支持/);assert.match(ui.node('app-picker-results').innerHTML,/暂不支持此浏览器计时/);assert.doesNotMatch(ui.node('app-picker-results').innerHTML,/使用扩展/);
  ui.input('app-picker-search','Microsoft Edge');assert.match(ui.node('app-picker-results').innerHTML,/使用扩展/);
  for(const app of installed)await ui.action('add-installed-app',{id:app.id});
  assert.equal(ui.calls.saveApps.length,0);
});

test('unresolved application selection opens the manual route and uses only the resolved executable identity',async()=>{
  const unresolved={id:'product:1234567890abcdef12345678',name:'Installed Reader',path:'',exe:'',trackable:false,selectable:false,manual_select:true,blocked_reason:'主程序尚未定位'};
  const ui=await dashboard(emptyReport(),{installed:[unresolved]});await ui.action('open-app-picker');
  await ui.action('resolve-installed-app',{id:unresolved.id});
  assert.equal(ui.calls.browse,1);assert.equal(ui.calls.saveApps.length,0);assert.equal(vm.runInContext('appPicker.open',ui.context),true,'cancelled executable selection keeps the library available');
  ui.native.browseResult=pickerApp('resolved-reader','reader');
  await ui.action('resolve-installed-app',{id:unresolved.id});
  assert.equal(ui.calls.browse,2);assert.equal(ui.calls.saveApps.length,0,'choosing the executable still requires the normal name/category dialog');
  assert.match(ui.node('modal-root').innerHTML,/value="Installed Reader"/);
  ui.node('new-app-name').value='Installed Reader';ui.node('new-app-category').value='research';
  await ui.action('save-browsed-app');
  assert.equal(ui.native.apps[0].id,'resolved-reader');assert.equal(ui.native.apps[0].path,'C:\\Apps\\resolved-reader.exe');
  assert.equal(ui.native.apps[0].inventory_id,unresolved.id);
  assert.ok(!Object.hasOwn(ui.native.apps[0],'blocked_reason'));
  await ui.action('open-app-picker');
  assert.match(ui.node('app-picker-results').innerHTML,/is-added/);assert.match(ui.node('app-picker-results').innerHTML,/已添加到学习统计/);
  assert.doesNotMatch(ui.node('app-picker-results').innerHTML,/<span>选择程序<\/span>/,'the product retains its resolved link after reopening');
  assert.doesNotMatch(ui.node('app-picker-results').innerHTML,/选择主程序后添加|is-blocked|is-resolvable/,'linked products expose only their added state');
});

test('binding an unresolved product to an existing disabled executable preserves the rule and its state',async()=>{
  const unresolved={id:'package:abcdef1234567890abcdef12',name:'Installed Product',path:'',trackable:false,manual_select:true,blocked_reason:'主程序尚未定位'};
  const existing=pickerApp('existing','My Custom Reader',{enabled:false,category:'notes'});
  const ui=await dashboard(emptyReport(),{apps:[existing],installed:[unresolved]});await ui.action('open-app-picker');
  ui.native.browseResult={...existing,name:'executable default name'};
  await ui.action('resolve-installed-app',{id:unresolved.id});
  assert.equal(ui.calls.saveApps.length,1);assert.equal(ui.native.apps.length,1);assert.equal(ui.native.apps[0].id,existing.id);
  assert.equal(ui.native.apps[0].name,'My Custom Reader');assert.equal(ui.native.apps[0].category,'notes');assert.equal(ui.native.apps[0].enabled,false);
  assert.equal(ui.native.apps[0].inventory_id,unresolved.id);assert.match(ui.node('app-picker-results').innerHTML,/已添加 · 已停用/);
  await ui.action('open-app-picker');assert.match(ui.node('app-picker-results').innerHTML,/is-added/);
  await ui.action('resolve-installed-app',{id:unresolved.id});assert.equal(ui.calls.saveApps.length,1,'repeat selection never duplicates or enables the existing rule');
});

test('explicitly untrackable entries cannot be added even if an executable is present',async()=>{
  const ui=await dashboard(emptyReport(),{installed:[pickerApp('runtime','Runtime',{trackable:false,manual_select:false}),pickerApp('service','Service',{selectable:false,manual_select:false})]});
  await ui.action('open-app-picker');
  for(const id of ['runtime','service'])await ui.action('add-installed-app',{id});
  assert.equal(ui.calls.saveApps.length,0);
});

test('rapid clicks on distinct apps are serialized and preserve every accepted addition',async()=>{
  const ui=await dashboard(emptyReport(),{installed:[pickerApp('alpha','Alpha'),pickerApp('beta','Beta')]});
  await ui.action('open-app-picker');
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  ui.native.beforeSave=()=>ui.calls.saveApps.length===1?gate:undefined;
  const first=ui.action('add-installed-app',{id:'alpha'}),second=ui.action('add-installed-app',{id:'beta'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.calls.saveApps.length,1,'second write waits for the first');
  release();await Promise.all([first,second]);
  assert.deepEqual(ui.native.apps.map(app=>app.id),['alpha','beta']);
  assert.deepEqual(ui.calls.saveApps[1].map(app=>app.id),['alpha','beta']);
});

test('a failed app save stays retryable and never displays a false added state',async()=>{
  const ui=await dashboard(emptyReport(),{installed:[pickerApp('editor','Editor')]});
  await ui.action('open-app-picker');ui.native.saveError='Simulated write failure';
  await ui.action('add-installed-app',{id:'editor'});
  assert.equal(ui.native.apps.length,0);
  assert.doesNotMatch(ui.node('app-picker-results').innerHTML,/is-added/);
  ui.native.saveError=null;await ui.action('add-installed-app',{id:'editor'});
  assert.equal(ui.native.apps.length,1);
});

test('late discovery cannot reopen a closed modal and discovery errors keep the manual fallback',async()=>{
  const ui=await dashboard();let release;
  ui.native.listHook=()=>new Promise(resolve=>{release=resolve;});
  const opening=ui.action('open-app-picker');await new Promise(resolve=>setImmediate(resolve));
  await ui.action('close-modal');release([pickerApp('late','Late App')]);await opening;
  assert.equal(ui.node('modal-root').innerHTML,'');
  ui.native.listHook=()=>{throw new Error('Unable to inspect installed apps');};
  await ui.action('open-app-picker');
  assert.match(ui.node('app-picker-results').innerHTML,/Unable to inspect installed apps/);
  assert.match(ui.node('modal-root').innerHTML,/选择 \.exe 文件/);
});

test('application icons accept bounded PNG data only and malformed images retain a generic fallback',async()=>{
  const ui=await dashboard();
  const safe=vm.runInContext('safePngIcon',ui.context),render=vm.runInContext('appIcon',ui.context);
  assert.equal(safe(onePixelPng),onePixelPng);
  for(const unsafe of ['https://example.com/icon.png','file:///C:/icon.png','data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=','data:image/png;base64,PHN2Zz48L3N2Zz4=']){
    assert.equal(safe(unsafe),'');assert.doesNotMatch(render({icon:unsafe}),/<img/);
  }
  const huge=Buffer.from(onePixelPng.split(',')[1],'base64');huge.writeUInt32BE(257,16);
  assert.equal(safe(`data:image/png;base64,${huge.toString('base64')}`),'');
  assert.match(render({icon:onePixelPng}),/native-app-fallback/);
  let removed=false;ui.documentEvents.get('error')({target:{hasAttribute:name=>name==='data-app-icon',remove(){removed=true;}}});
  assert.equal(removed,true,'decode failure reveals the pre-rendered generic icon');
});

test('local file permission guidance distinguishes missing authorization from normal website tracking',async()=>{
  const ui=await dashboard();
  const guide=vm.runInContext('localFilePermissionGuide()',ui.context);
  assert.match(guide,/chrome:\/\/extensions/);assert.match(guide,/edge:\/\/extensions/);
  assert.match(guide,/允许访问文件网址/);assert.match(guide,/未授权/);
  assert.match(guide,/普通 HTTP \/ HTTPS 学习网站仍按白名单正常统计/);
  assert.match(guide,/不传文件名、完整路径或文件正文/);
});

test('document records and manual corrections use explicit local-file labels',async()=>{
  const report=provisionalReport();report.sessions[0]={...report.sessions[0],kind:'document',name:'Edge · 本地 PDF',category:'本地文件阅读'};
  const ui=await dashboard(report);await ui.openRecords();
  assert.match(ui.node('content').innerHTML,/record-kind">本地文件</);
  assert.match(ui.node('content').innerHTML,/本地文件阅读/);
  await ui.action('manual');
  assert.match(ui.node('modal-root').innerHTML,/<option value="本地文件阅读">本地文件阅读<\/option>/);
  ui.node('manual-date').value='2026-11-04';ui.node('manual-minutes').value='10';ui.node('manual-name').value='补记本地阅读';ui.node('manual-category').value='本地文件阅读';
  await ui.action('save-manual');
  assert.equal(ui.calls.manual[0].category,'本地文件阅读');
});
