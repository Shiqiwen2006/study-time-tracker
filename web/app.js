/* Offline desktop interface. No analytics, third-party assets, or network requests. */
'use strict';
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const e = escapeHtml;
const icons = {
  overview:'<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>',
  apps:'<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
  websites:'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c5 5 5 13 0 18-5-5-5-13 0-18z"/>',
  records:'<path d="M8 3H5a2 2 0 0 0-2 2v15a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V5a2 2 0 0 0-2-2h-3M8 2h8v5H8zM7 12h10M7 16h7"/>',
  settings:'<path d="m9 3-1 3-3 1-2 4 2 3 1 3 4 3 3-1 4-1 3-4-1-3-1-4-4-2z"/><circle cx="12" cy="12" r="3"/>',
  pause:'<path d="M8 5v14M16 5v14"/>', play:'<path d="m8 4 12 8-12 8z"/>',
  plus:'<path d="M12 5v14M5 12h14"/>', close:'<path d="m6 6 12 12M6 18 18 6"/>',
  arrow:'<path d="M5 12h14m-5-5 5 5-5 5"/>', download:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
  scan:'<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M7 12h10M12 7v10"/>',
  search:'<circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/>',
  trash:'<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/>',
  check:'<path d="m5 12 4 4L19 6"/>', clock:'<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
  shield:'<path d="m12 3 8 3v6c0 4-5 8-8 9-3-1-8-5-8-9V6z"/><path d="m8 12 3 3 5-6"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v1"/>',
  folder:'<path d="M3 7V4h7l2 3h9v13H3z"/>', chart:'<path d="M4 4v16h17M8 16v-5m5 5V7m5 9V4"/>',
  copy:'<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>',
  link:'<path d="m10 14 4-4m-6 1-2 2a4 4 0 0 0 5 6l3-3m-4-8 3-3a4 4 0 0 1 6 5l-3 3"/>',
  sparkle:'<path d="m12 3 2.3 6.7L21 12l-6.7 2.3L12 21l-2.3-6.7L3 12l6.7-2.3z"/>',
  keyboard:'<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h1m3 0h1m3 0h1m3 0h0M6 13h1m3 0h1m3 0h1m3 0h0M7 16h10"/>',
};
function icon(name, size = 17, cls = '') {
  return `<svg class="${e(cls)}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.apps}</svg>`;
}
const pageNames = {overview:'概览', apps:'学习软件', websites:'学习网站', records:'时间记录', settings:'设置'};
const appState = {page:'overview', range:'today', start:'', end:'', data:null, busy:false, connected:false, scanResults:[], browserSetup:null, appSearch:'', siteSearch:'', siteDraft:{domain:'',category:'research'}, renderedConfig:'', chartGroup:'source', chartHover:false};
const PICKER_PAGE_SIZE=80;
const appPicker={open:false,request:0,apps:[],filter:'all',search:'',visibleCount:PICKER_PAGE_SIZE,loading:false,error:'',savingIds:new Set(),writeQueue:Promise.resolve(),lastAdded:''};
const appIconCache=new Map(),validatedIconCache=new Map();
const DEMO = new URLSearchParams(location.search).get('demo') === '1';
const TZ = 'Asia/Shanghai';
function dateKey(date = new Date()) { const parts=new Intl.DateTimeFormat('en-CA', {timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date); const get=type=>parts.find(part=>part.type===type).value;return `${get('year')}-${get('month')}-${get('day')}`; }
function shortTime(seconds) {
  const negative = Number(seconds) < 0;
  const s = Math.round(Math.abs(Number(seconds) || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
  const result = h ? `${h} 小时 ${m} 分钟` : m ? `${m} 分钟` : `${s} 秒`;
  return (negative ? '−' : '') + result;
}
function compactTime(seconds) {
  const s = Math.round(Math.abs(Number(seconds) || 0));
  return (Number(seconds) < 0 ? '−' : '') + (s >= 3600 ? `${Math.floor(s / 3600)} 小时 ${Math.floor(s % 3600 / 60)} 分` : s >= 60 ? `${Math.floor(s / 60)} 分` : `${s} 秒`);
}
function formatStamp(value, includeDate = false) {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(typeof value === 'number' ? value * (value < 1e12 ? 1000 : 1) : value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('zh-CN', {timeZone:TZ,...(includeDate ? {month:'2-digit',day:'2-digit'} : {}),hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(date);
}
function toast(message, error = false) {
  const node = document.createElement('div');
  node.className = `toast${error ? ' error' : ''}`;
  node.textContent = message;
  $('#toast-root').append(node);
  setTimeout(() => node.remove(), error ? 7000 : 4300);
}
async function api(method, ...args) {
  const bridge = DEMO ? demoApi : window.pywebview?.api;
  if (!bridge || typeof bridge[method] !== 'function') throw new Error('本机统计服务尚未就绪，请稍后重试。');
  const result = await bridge[method](...args);
  if (result && typeof result === 'object' && result.error) throw new Error(result.error);
  return result;
}
function params() { return {range:appState.range, ...(appState.range === 'custom' ? {start:appState.start,end:appState.end} : {})}; }
function categoryName(value) {
  const map = {ai:'AI 助手', agent:'AI 助手', coding:'编程开发', development:'编程开发', research:'论文研究', notes:'笔记整理', reading:'文献阅读', docs:'技术文档', academic:'学术检索', website:'学习网站', document:'本地文件阅读', other:'其他学习', manual:'手动修正'};
  return map[value] || value || '学习工具';
}
function avatar(name, kind = '', index = 0) {
  const colors = ['','purple','green','gray'];
  return `<span class="source-avatar ${colors[index % colors.length]}">${kind === 'website' ? icon('websites',16) : e(String(name || '?').slice(0,1).toUpperCase())}</span>`;
}
function appPathKey(app){return String(app?.path||'').replaceAll('/','\\').toLowerCase();}
function inventoryId(value){return typeof value==='string'&&/^(product|package):[a-f0-9]{24}$/.test(value)?value:'';}
function isSameApp(left,right){
  if(!left||!right)return false;
  const leftIds=[left.id,inventoryId(left.inventory_id)].filter(Boolean).map(String),rightIds=[right.id,inventoryId(right.inventory_id)].filter(Boolean).map(String);
  return leftIds.some(id=>rightIds.includes(id))||!!(appPathKey(left)&&appPathKey(left)===appPathKey(right));
}
function serializableApp(app){
  const result={id:app.id,name:app.name,path:app.path,exe:app.exe,category:app.category||'自定义软件',enabled:app.enabled!==false};
  if(typeof app.package_family==='string')result.package_family=app.package_family;
  if(inventoryId(app.inventory_id))result.inventory_id=app.inventory_id;
  return result;
}
function safePngIcon(value){
  if(typeof value!=='string'||value.length>180000||!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value))return '';
  if(validatedIconCache.has(value))return validatedIconCache.get(value);
  let safe='';
  try{
    const encoded=value.slice('data:image/png;base64,'.length);
    if(encoded.length%4!==0)throw new Error('invalid base64');
    const bytes=atob(encoded);
    const signature=[137,80,78,71,13,10,26,10];
    if(bytes.length<33||signature.some((byte,index)=>bytes.charCodeAt(index)!==byte)||bytes.slice(12,16)!=='IHDR')throw new Error('invalid PNG');
    const read32=offset=>((bytes.charCodeAt(offset)*0x1000000)+(bytes.charCodeAt(offset+1)<<16)+(bytes.charCodeAt(offset+2)<<8)+bytes.charCodeAt(offset+3));
    const width=read32(16),height=read32(20);
    if(read32(8)!==13||width<1||height<1||width>256||height>256)throw new Error('oversized icon');
    safe=value;
  }catch(_error){}
  if(validatedIconCache.size<1500)validatedIconCache.set(value,safe);
  return safe;
}
function appIcon(app){
  const candidate=app.icon||appIconCache.get(String(app.id))||appIconCache.get(appPathKey(app));
  const source=safePngIcon(candidate);
  return `<span class="native-app-icon" aria-hidden="true"><span class="native-app-fallback">${icon('apps',22)}</span>${source?`<img data-app-icon src="${source}" alt="" loading="lazy" decoding="async">`:''}</span>`;
}
function isBrowserApp(app){
  const exe=String(app.exe||app.path||'').replaceAll('\\','/').split('/').at(-1).toLowerCase();
  const browsers=['chrome.exe','msedge.exe','firefox.exe','brave.exe','slbrowser.exe','quark.exe','iexplore.exe','opera.exe','vivaldi.exe','360chrome.exe','360se.exe','sogouexplorer.exe'];
  return !!app.is_browser||browsers.includes(exe);
}
function supportsBrowserExtension(app){
  if(typeof app.browser_supported==='boolean')return app.browser_supported;
  const exe=String(app.exe||app.path||'').replaceAll('\\','/').split('/').at(-1).toLowerCase();
  return ['chrome.exe','msedge.exe'].includes(exe)||(!exe&&/^(Google Chrome|Microsoft Edge)$/i.test(String(app.name||'')));
}
function appBlockedReason(app){
  if(isBrowserApp(app))return supportsBrowserExtension(app)?'浏览器不能整应用添加；Chrome/Edge 可统计白名单网站和已授权本地文件':'暂不支持此浏览器计时；可使用 Chrome 或 Edge 的连接扩展';
  if(app.blocked_reason)return String(app.blocked_reason);
  if(app.trackable===false||app.selectable===false)return '无法直接计时，请先选择应用的主程序';
  if(!app.path||!String(app.path).toLowerCase().endsWith('.exe'))return '暂未找到应用程序，请手动选择 .exe';
  return '';
}
function canResolveApp(app){return !isBrowserApp(app)&&app.manual_select!==false&&(app.manual_select===true||(!app.path&&!app.blocked_reason));}
function statusInfo() {
  const status = appState.data?.status || {};
  if (!appState.connected) return {text:'服务连接中',short:'连接中',dot:'gray'};
  if (status.paused) return {text:'统计已暂停',short:'已暂停',dot:'gray'};
  if (Number(status.idle_seconds) >= 180 || status.state === 'idle') return {text:'空闲中，计时已暂停',short:'空闲中',dot:'gray'};
  if (status.state === 'blocked') return String(status.message || '').includes('读取当前窗口') ? {text:'窗口识别暂不可用，等待恢复',short:'等待识别恢复',dot:'gray'} : {text:'当前暂未计时，等待恢复',short:'暂停统计',dot:'gray'};
  if (['locked','suspended'].includes(status.state)) return {text:'锁屏或休眠，暂停统计',short:'暂停统计',dot:'gray'};
  if (status.current_name) return {text:`正在记录 · ${status.current_name}`,short:'正在统计',dot:'green'};
  return {text:'等待学习应用进入前台',short:'后台守候中',dot:'blue'};
}
function updateChrome() {
  const status = statusInfo();
  const paused = !!appState.data?.status?.paused;
  $('#sidebar-status').innerHTML = `<span class="status-dot ${status.dot}"></span><span>${e(status.short)}</span>`;
  $('#pause-button').disabled = !appState.connected;
  $('#pause-button').innerHTML = `${icon(paused ? 'play' : 'pause',12)}${paused ? '恢复统计' : '暂停统计'}`;
  $('#version').textContent = `学习时长统计系统 · ${appState.data?.version || '1.3.0'}`;
  const serviceMessage=appState.data?.status?.message || '';
  $('#service-notice').hidden=!serviceMessage;
  $('#service-notice').innerHTML=serviceMessage ? `${icon('info',15)}<span>${e(serviceMessage)}</span>` : '';
  const browserStatus=$('#browser-connection-status');
  if(browserStatus){const connected=!!appState.data?.status?.browser_connected;browserStatus.innerHTML=`<span class="status-dot ${connected?'green':'gray'}"></span>${connected?'扩展已连接':'等待扩展连接'}`;}
  $('#breadcrumb').textContent = pageNames[appState.page];
  $('#today-label').textContent = new Intl.DateTimeFormat('zh-CN', {timeZone:TZ,month:'long',day:'numeric',weekday:'long'}).format(new Date());
  if ($('#navigation').dataset.page !== appState.page) {
    $('#navigation').innerHTML = Object.entries(pageNames).map(([key,label]) => `<a href="#${key}" class="nav-item${appState.page === key ? ' active' : ''}"${appState.page === key ? ' aria-current="page"' : ''}>${icon(key,18,'nav-icon')}<span>${label}</span></a>`).join('');
    $('#navigation').dataset.page=appState.page;
  }
}
function heading(eyebrow, title, subtitle, actions = '') {
  return `<div class="page-head"><div><div class="eyebrow">${e(eyebrow)}</div><h1>${e(title)}</h1><p class="subtitle">${e(subtitle)}</p></div>${actions ? `<div class="head-actions">${actions}</div>` : ''}</div>`;
}
function periodToolbar() {
  return `<div class="period-toolbar"><div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><div class="segmented" role="group" aria-label="统计范围">${[['today','今日'],['week','本周'],['month','本月'],['custom','自定义']].map(([key,label])=>`<button data-action="range" data-value="${key}" class="${appState.range === key ? 'active' : ''}" aria-pressed="${appState.range === key}">${label}</button>`).join('')}</div>${appState.range === 'custom' ? `<div class="date-range"><input type="date" id="range-start" aria-label="起始日期" value="${e(appState.start)}" max="${dateKey()}"><span style="color:#aaa;font-size:10px">至</span><input type="date" id="range-end" aria-label="结束日期" value="${e(appState.end)}" max="${dateKey()}"><button class="btn btn-soft" data-action="apply-range" style="padding:7px 10px;min-height:30px">查看</button></div>` : ''}</div><span class="toolbar-note">${icon('clock',12)} 实时更新</span></div>`;
}
function emptyState(title, subtitle, symbol = 'chart', action = '') {
  return `<div class="empty-state"><span class="empty-icon">${icon(symbol,35)}</span><h3>${e(title)}</h3><p>${e(subtitle)}</p>${action}</div>`;
}
function signedTime(seconds) { return `${Number(seconds)>0?'+':''}${shortTime(seconds)}`; }
function distributionPercent(value) { return `${Number(value)>0&&Number(value)<0.1?'＜0.1':Number(value)<1&&Number(value)>0?Number(value).toFixed(1):Math.round(Number(value)||0)}%`; }
function donutPanel(distribution) {
  const switcher=`<div class="segmented chart-group" role="group" aria-label="饼图分组方式">${[['source','按来源'],['category','按分类']].map(([value,label])=>`<button data-action="chart-group" data-value="${value}" class="${appState.chartGroup===value?'active':''}" aria-pressed="${appState.chartGroup===value}">${label}</button>`).join('')}</div>`;
  let arcs='',offset=0;
  for(const item of distribution.items){
    const tip=`${item.name} · ${shortTime(item.seconds)} · ${distributionPercent(item.percent)}`;
    arcs+=`<circle class="donut-segment" cx="130" cy="130" r="94" fill="none" stroke="${item.color}" stroke-width="31" pathLength="100" stroke-dasharray="${item.percent.toFixed(7)} ${(100-item.percent).toFixed(7)}" stroke-dashoffset="${(-offset).toFixed(7)}" transform="rotate(-90 130 130)" tabindex="0" role="img" aria-label="${e(tip)}" data-chart-tip="${e(tip)}" data-chart-key="${e(item.id)}"><title>${e(tip)}</title></circle>`;
    offset+=item.percent;
  }
  const legend=distribution.items.length?distribution.items.map(item=>`<div class="donut-legend-row" tabindex="0" data-chart-tip="${e(`${item.name} · ${shortTime(item.seconds)} · ${distributionPercent(item.percent)}`)}" data-chart-key="legend-${e(item.id)}"><span class="legend-color" style="background:${item.color}"></span><span class="legend-source" title="${e(item.name)}">${e(item.name)}</span><span class="legend-duration">${e(compactTime(item.seconds))}</span><span class="legend-percent">${distributionPercent(item.percent)}</span></div>`).join(''):`<div class="donut-empty-copy"><h3>下一段专注，从这里开始。</h3><p>打开已启用的学习软件或网站，时间会在这里汇成一幅清晰的图景。</p></div>`;
  const manualNote=distribution.manual_count?`<span class="manual-note">手动修正 ${e(signedTime(distribution.manual_seconds))} 已计入总时长，未纳入圆环占比。</span>`:'';
  return `<section class="card distribution-card"><div class="card-head"><div><h2>今天，时间花在哪里</h2><p class="chart-subtitle">自动记录的时间组成</p></div>${switcher}</div><div class="donut-layout"><div class="donut-wrap"><svg class="donut-chart" viewBox="0 0 260 260" role="group" aria-label="今日自动学习时长组成饼图">${distribution.total_seconds>0?arcs:'<circle cx="130" cy="130" r="94" fill="none" stroke="#eef0f5" stroke-width="27" stroke-dasharray="3 5"/>'}</svg><div class="donut-center"><span>自动记录</span><strong>${distribution.total_seconds?e(compactTime(distribution.total_seconds)):'暂无记录'}</strong><small>${distribution.source_count?`${distribution.source_count} 个学习来源`:'等待你的第一段专注'}</small></div></div><div class="donut-legend"><div class="legend-head"><span>${appState.chartGroup==='category'?'学习分类':'学习来源'}</span><span>时长 / 占比</span></div>${legend}</div></div><div class="chart-footnote"><span>${icon('info',13)}圆环包含 ${e(shortTime(distribution.pending_seconds))} 待确认时长，连续空闲 3 分钟时会回扣。</span>${manualNote}</div></section>`;
}
function calendarPanel(calendar,report) {
  const isMonth=appState.range==='month',isWeek=appState.range==='week';
  const title=isWeek?'这一周，专注在发生':isMonth?'把一个月的积累，看清楚':'你的学习时间线';
  const max=calendar.max_seconds;
  const units=max>=3600?'小时':'分钟';
  const unit=max>=3600?3600:60;
  const natural=Math.max(max/unit,1);
  const tickStep=natural<=4?1:natural<=10?2:natural<=20?5:natural<=60?15:Math.ceil(natural/4/10)*10;
  const top=Math.ceil(natural/tickStep)*tickStep*unit;
  const weekdays=['一','二','三','四','五','六','日'];
  const dateRange=calendar.days.length?`${calendar.days[0].date.replaceAll('-','.')} — ${calendar.days.at(-1).date.replaceAll('-','.')}`:'';
  const ticks=[0,.25,.5,.75,1].map(fraction=>({value:top*fraction,position:fraction*100}));
  const axis=ticks.map(tick=>`<span style="bottom:${tick.position}%">${Number((tick.value/unit).toFixed(1))}</span>`).join('');
  const grids=ticks.map(tick=>`<i style="bottom:${tick.position}%"></i>`).join('');
  const monthlyLabels=new Set([1,5,10,15,20,25,calendar.days.length]);
  const columns=calendar.days.map((day,index)=>{
    const amount=Math.max(0,Number(day.seconds)||0),pending=Math.min(amount,day.pending_seconds||0);
    const height=amount/top*100,pendingHeight=amount?pending/amount*100:0;
    const dayNumber=Number(day.date.slice(-2));
    const dateLabel=isWeek?`周${weekdays[index]}`:isMonth?(monthlyLabels.has(dayNumber)||day.is_today?String(dayNumber):''):(index%Math.max(1,Math.ceil(calendar.days.length/9))===0?day.date.slice(5).replace('-','/'):day.is_today?'今天':'');
    const tip=day.is_future?`${day.date} · 尚未到来`:`${day.date}${day.is_today?' · 今天':''} · ${shortTime(day.seconds)}${pending?`（含待确认 ${shortTime(pending)}）`:''}`;
    return `<div class="calendar-column${day.is_future?' future':''}${day.is_today?' today':''}"><button class="bar-hit" data-chart-tip="${e(tip)}" data-chart-key="day-${e(day.date)}" aria-label="${e(tip)}">${day.is_future?'<span class="future-slot" aria-hidden="true"></span>':amount>0?`<span class="bar-body" style="height:${height}%"><span class="pending-cap" style="height:${pendingHeight}%"></span></span>`:'<span class="zero-point" aria-hidden="true"></span>'}</button><span class="calendar-day-label">${e(dateLabel)}</span>${isWeek?`<span class="calendar-date-label">${e(day.date.slice(5).replace('-','/'))}</span>`:''}</div>`;
  }).join('');
  const best=calendar.best_day;
  const manual=StudyCharts.buildDistribution(report.sessions,{limit:5});
  return `<section class="card calendar-card"><div class="card-head"><div><h2>${title}</h2><p class="chart-subtitle">${e(dateRange)}</p></div><div class="bar-key"><span><i></i>已确认</span><span><i class="pending"></i>待确认</span><span><i class="future"></i>未到日期</span></div></div><div class="calendar-chart"><div class="axis-unit">${units}</div><div class="y-axis">${axis}</div><div class="calendar-plot"><div class="plot-grid">${grids}</div><div class="calendar-columns${isMonth?' monthly':''}" style="grid-template-columns:repeat(${Math.max(1,calendar.days.length)},minmax(0,1fr))">${columns}</div></div></div><div class="calendar-summary"><div><span>日均学习</span><strong>${e(compactTime(calendar.average_seconds))}</strong><small>按已过 ${calendar.elapsed_days} 个自然日计算</small></div><div><span>最投入的一天</span><strong>${best?e(compactTime(best.seconds)):'—'}</strong><small>${best?e(best.date.replaceAll('-','.')):'尚无学习记录'}</small></div><div><span>有学习记录的日子</span><strong>${calendar.active_days}<em> / ${calendar.elapsed_days} 天</em></strong><small>未来日期不参与统计</small></div></div><div class="chart-footnote"><span>${icon('info',13)}柱状图包含手动修正与待确认时长；待确认部分用浅色纹理标记。</span>${manual.manual_count?`<span class="manual-note">所选时段手动修正合计 ${e(signedTime(manual.manual_seconds))}。</span>`:''}</div></section>`;
}
function sourceRanking(report) {
  const distribution=StudyCharts.buildDistribution(report.sessions,{groupBy:'source',limit:6});
  const items=distribution.items;
  const max=Math.max(...items.map(item=>item.seconds),1);
  return `<section class="card source-ranking"><div class="card-head"><h2>学习来源明细</h2><small>自动记录 · ${distribution.source_count} 个来源</small></div>${items.length?`<div class="source-ranking-grid">${items.map(item=>`<div class="source-detail-row"><span class="legend-color" style="background:${item.color}"></span><div class="source-detail-info"><span>${e(item.name)}</span><div class="rank-track"><i style="width:${item.seconds/max*100}%;background:${item.color}"></i></div></div><strong>${e(compactTime(item.seconds))}</strong></div>`).join('')}</div>`:`<p class="ranking-empty">自动记录积累后，常用的学习软件与网站会显示在这里。</p>`}</section>`;
}
function renderOverview() {
  const {report={},config={},status={}}=appState.data||{};
  const total=Math.max(0,Number(report.total_seconds)||0),hours=Math.floor(total/3600),minutes=Math.floor(total%3600/60);
  const heroTime=total<60?`<strong>${total>0&&total<1?'不足 1':Math.floor(total)}</strong><span>秒</span>`:`<strong>${hours}</strong><span>小时</span><strong>${minutes}</strong><span>分钟</span>`;
  const names={today:'今日学习时长',week:'本周学习时长',month:'本月学习时长',custom:'所选时段学习时长'};
  const distribution=StudyCharts.buildDistribution(report.sessions,{groupBy:appState.chartGroup,limit:5});
  const info=statusInfo(),connection=!!status.browser_connected;
  const chart=appState.range==='today'?donutPanel(distribution):calendarPanel(StudyCharts.buildCalendar(report.daily,report.sessions,{...params(),today:dateKey()}),report);
  return `<div class="overview-layout">${heading('','学习概览','',`<button class="btn" data-action="export">${icon('download',14)}导出记录</button>`)}${periodToolbar()}<section class="card overview-summary"><div class="summary-numbers"><div class="summary-total"><div class="hero-label">${e(names[appState.range])}</div><div class="total-time">${heroTime}</div></div><div class="summary-metric"><span>已确认</span><strong>${e(compactTime(report.confirmed_seconds||0))}</strong><small>已写入本机记录</small></div><div class="summary-metric"><span>待确认</span><strong>${e(compactTime(report.pending_seconds||0))}</strong><small>空闲超时将回扣</small></div><div class="summary-metric"><span>学习来源</span><strong>${distribution.source_count}<em> 个</em></strong><small>${(config.apps||[]).filter(app=>app.enabled).length} 个软件已启用</small></div></div><div class="summary-status"><span class="current-source"><span class="status-dot ${info.dot}"></span><span>${e(info.text)}</span></span><button class="summary-browser" data-action="go-settings">${icon('websites',13)}${connection?'扩展已连接':'连接浏览器扩展'}${icon('arrow',12)}</button></div></section>${chart}${sourceRanking(report)}</div>`;
}
function renderApps() {
  const apps = appState.data?.config?.apps || [];
  const needle = appState.appSearch.toLowerCase();
  const filtered = apps.filter(app => `${app.name} ${app.path || ''} ${app.exe || ''}`.toLowerCase().includes(needle));
  return heading('TOOLS FOR YOUR MIND','好工具，让学习更自在。','选择你希望记录的软件。只在它获得前台焦点时计时。',`<button class="btn" data-action="scan">${icon('sparkle',14)}推荐软件</button><button class="btn btn-primary" data-action="open-app-picker">${icon('plus',14)}添加软件</button>`)+
    `<div class="info-banner">${icon('info',15)}<span>打开“添加软件”查看全部已安装应用。可计时的软件直接添加，未找到主程序时可手动选择 .exe。</span></div><section class="card list-card"><div class="list-toolbar"><label class="search-box">${icon('search',14)}<input id="app-search" placeholder="搜索软件" aria-label="搜索软件" value="${e(appState.appSearch)}"></label><span class="count-badge">已启用 ${apps.filter(app=>app.enabled).length} / ${apps.length} 个</span></div><div id="app-list">${renderAppRows(filtered,apps.length)}</div></section>`;
}
function renderAppRows(apps,totalCount) {
  if (!apps.length) return emptyState(totalCount ? '没有找到匹配的软件' : '添加你的第一件学习工具',totalCount ? '换一个名称试试。' : '点击“添加软件”选择本机应用，也可以手动选择 .exe 文件。','apps');
  return apps.map((app,index)=>`<div class="app-row${app.enabled ? '' : ' disabled'}">${appIcon(app)}<div class="app-info"><div class="app-name">${e(app.name)}</div><div class="app-path" title="${e(app.path || app.exe)}">${e(app.path || app.exe || '按应用身份匹配')}</div></div><span class="category-pill">${e(categoryName(app.category))}</span><button class="switch" role="switch" aria-checked="${!!app.enabled}" aria-label="${e(app.enabled ? '停用' : '启用')} ${e(app.name)}" data-action="toggle-app" data-id="${e(app.id)}"></button><button class="icon-button danger" data-action="remove-app" data-id="${e(app.id)}" aria-label="移除 ${e(app.name)}">${icon('trash',14)}</button></div>`).join('');
}
function renderWebsites() {
  const websites = appState.data?.config?.websites || [];
  return heading('A MORE INTENTIONAL WEB','让浏览，也成为积累。','只有白名单网站的前台活动标签页会计时。')+
    `<div class="info-banner">${icon('shield',15)}<span>Bilibili、YouTube 等视频网站不计时。这里只按域名判断；白名单网页内嵌视频仍随页面计时。</span></div><section class="card site-add-card"><label for="site-domain">添加学习网站</label><form id="add-site-form" class="add-site-form"><input class="text-input" id="site-domain" placeholder="域名，例如 docs.python.org" aria-label="网站域名" required autocomplete="off" spellcheck="false"><select class="select-input" id="site-category" aria-label="网站分类"><option value="research">论文研究</option><option value="academic">学术检索</option><option value="docs">技术文档</option><option value="ai">AI 助手</option><option value="coding">编程开发</option><option value="other">其他学习</option></select><button class="btn btn-primary" type="submit">${icon('plus',14)}添加网站</button></form><p class="field-note">仅记录域名，不保存完整网址、网页标题、正文或浏览历史。域名规则包含其子域名。</p></section><section class="card list-card"><div class="list-toolbar"><label class="search-box">${icon('search',14)}<input id="site-search" placeholder="搜索网站" aria-label="搜索网站" value="${e(appState.siteSearch)}"></label><span class="count-badge">${websites.filter(site=>site.enabled !== false).length} 个已启用</span></div><div id="website-list">${renderWebsiteRows(websites.filter(site=>site.domain.toLowerCase().includes(appState.siteSearch.toLowerCase())),websites.length)}</div></section>`;
}
function renderWebsiteRows(websites,totalCount) {
  if (!websites.length) return emptyState(totalCount ? '没有找到匹配的网站' : '为学习留一份白名单',totalCount ? '换一个域名试试。' : '添加你常用的论文、代码或技术文档网站。','websites');
  return websites.map(site=>`<div class="app-row website-row${site.enabled === false ? ' disabled' : ''}">${avatar(site.domain,'website')}<div class="app-info"><div class="app-name">${e(site.domain)}</div><div class="app-path">域名及其子域名</div></div><span class="category-pill">${e(categoryName(site.category))}</span><button class="switch" role="switch" aria-checked="${site.enabled !== false}" aria-label="${site.enabled !== false ? '停用' : '启用'} ${e(site.domain)}" data-action="toggle-site" data-domain="${e(site.domain)}"></button><button class="icon-button danger" data-action="remove-site" data-domain="${e(site.domain)}" aria-label="移除 ${e(site.domain)}">${icon('trash',14)}</button></div>`).join('');
}
function sourceKindLabel(kind){return {app:'软件',website:'网站',document:'本地文件',manual:'手动修正'}[kind]||'学习来源';}
function renderRecords() {
  const sessions = appState.data?.report?.sessions || [];
  return heading('MOMENTS THAT ADD UP','每一段时间，都有来处。','查看学习记录，或手动修正遗漏与误计的时长。',`<button class="btn" data-action="export">${icon('download',14)}导出 CSV</button><button class="btn btn-primary" data-action="manual">${icon('plus',14)}修正记录</button>`)+periodToolbar()+
    `<section class="card list-card">${sessions.length ? `<table class="records-table"><thead><tr><th>学习来源</th><th>日期 / 时间</th><th>分类</th><th>时长</th><th aria-label="操作"></th></tr></thead><tbody>${sessions.map(row=>`<tr><td><span>${e(row.name)}</span><small class="record-kind">${e(sourceKindLabel(row.kind))}</small>${row.manual ? '<span class="manual-badge">修正</span>' : row.pending ? '<span class="pending-badge">待确认</span>' : ''}</td><td class="time-cell">${e(formatStamp(row.start,true))}${row.manual ? '' : ` — ${e(formatStamp(row.end))}`}</td><td>${e(categoryName(row.category))}</td><td class="time-cell${Number(row.seconds)<0 ? ' negative' : ''}">${e(shortTime(row.seconds))}</td><td>${row.manual ? `<button class="icon-button danger" data-action="delete-manual" data-id="${e(row.id)}" aria-label="删除这条手动修正">${icon('trash',14)}</button>` : ''}</td></tr>`).join('')}</tbody></table><div class="record-info">显示 ${sessions.length} 条记录。待确认的空闲片段可能回扣；导出以本机保存的记录为准。</div>` : emptyState('这里会留下你的学习足迹','选定时间内暂无记录。打开已启用的软件开始学习，也可以添加手动修正。','records',`<button class="btn btn-soft" data-action="manual">添加手动记录</button>`)}</section>`;
}
function localFilePermissionGuide(){
  return `<section class="file-permission-guide" aria-label="浏览器本地文件阅读权限"><h3>${icon('folder',16)}浏览器阅读本地文件</h3><p>需要统计本地 PDF、电子书、文本、网页、表格或图片时，请在完成配对后，单独开启浏览器的文件访问权限。</p><ol><li><strong>Chrome：</strong>在地址栏打开 <code>chrome://extensions</code>，找到“学习时长统计系统 · 浏览器连接”，点击“详情”。</li><li><strong>Edge：</strong>在地址栏打开 <code>edge://extensions</code>，找到同一扩展，点击“详细信息”。</li><li>开启 <strong>“允许访问文件网址”</strong>（部分版本显示“允许访问文件 URL”）。也可从扩展弹窗打开对应的权限设置页。</li></ol><div class="file-permission-note"><strong>未授权：</strong>本地文件阅读不计时；已配对的普通 HTTP / HTTPS 学习网站仍按白名单正常统计。</div><p class="file-permission-privacy">是否已授权请查看扩展弹窗。本地文件只上报阅读类别，不传文件名、完整路径或文件正文。</p></section>`;
}
function renderSettings() {
  const config = appState.data?.config || {}, connected = !!appState.data?.status?.browser_connected;
  return heading('MAKE IT YOURS','按你的节奏，安静记录。','不打扰专注，也不让数据离开你的电脑。')+
    `<div class="setting-grid"><div><section class="card settings-card"><h2>统计偏好</h2><div class="setting-row"><div><div class="setting-row-title">登录 Windows 后自动启动</div><div class="setting-row-note">在系统托盘中运行，随时开始或暂停统计。</div></div><button class="switch" role="switch" aria-checked="${!!config.autostart}" aria-label="登录 Windows 后自动启动" data-action="autostart"></button></div><div class="setting-row"><div><div class="setting-row-title">键鼠空闲回扣</div><div class="setting-row-note">连续 3 分钟无键盘或鼠标活动，回扣这段空闲时间；恢复操作后继续统计。</div></div><span class="setting-value">3 分钟</span></div><div class="setting-row"><div><div class="setting-row-title">只记录前台窗口</div><div class="setting-row-note">后台 Agent 执行、锁屏和休眠时间不计入。</div></div><span class="setting-value">已启用</span></div><div class="setting-row"><div><div class="setting-row-title">自然日划分</div><div class="setting-row-note">所有日期和跨午夜记录统一按北京时间计算。</div></div><span class="setting-value">UTC +8</span></div></section><section class="card settings-card"><h2>你的数据，留在你的电脑。</h2><div class="privacy-grid"><div class="privacy-item">${icon('shield',16)}<span>只保存应用或网站标识与时长，不收集键盘内容、屏幕截图或文档正文。</span></div><div class="privacy-item">${icon('folder',16)}<span>学习记录保存在本机。代码仓库不包含你的统计记录、应用清单或配对码。</span></div></div><div class="extension-actions"><button class="btn" data-action="open-data">${icon('folder',14)}打开数据目录</button><button class="btn" data-action="export">${icon('download',14)}导出记录</button></div></section><section class="card settings-card"><h2>退出程序</h2><p class="field-note">关闭窗口会留在系统托盘继续统计。完全退出后，统计暂停至下次启动；未确认片段会丢弃。</p><button class="btn" style="margin-top:16px" data-action="quit">完全退出</button></section></div><div><section class="card settings-card"><div class="extension-symbol">${icon('websites',25)}</div><h2 class="extension-title">把学习网页，也记录下来。</h2><p class="extension-copy">连接 Chrome 或 Edge 扩展，将当前活动标签页的域名，或已授权的本地文件阅读类别发送给本机程序。</p><div id="browser-connection-status" class="connection-status" style="margin-top:16px;color:#6e6e73"><span class="status-dot ${connected ? 'green' : 'gray'}"></span>${connected ? '扩展已连接' : '等待扩展连接'}</div><ol class="extension-steps"><li><strong>打开扩展目录。</strong><br>点击下方按钮，定位到本程序附带的扩展文件。</li><li><strong>在浏览器中加载扩展。</strong><br>打开扩展管理页，启用开发者模式，选择“加载已解压的扩展”，选中该目录。</li><li><strong>完成本机配对。</strong><br>获取配对码，在扩展面板中填写，然后连接。Chrome 与 Edge 可分别配置。</li></ol>${localFilePermissionGuide()}<div class="extension-actions"><button class="btn btn-primary" data-action="open-extension">${icon('folder',14)}打开扩展目录</button><button class="btn" data-action="show-token">${icon('link',14)}${appState.browserSetup ? '隐藏配对码' : '获取配对码'}</button></div>${appState.browserSetup ? `<div class="token-box"><label>本机配对码 · 请勿分享</label><code>${e(appState.browserSetup.token)}</code><div class="field-note">本机端口：${e(appState.browserSetup.port)}</div><button class="btn btn-soft" data-action="copy-token">${icon('copy',13)}复制配对码</button></div>` : ''}<p class="field-note" style="margin-top:20px">未连接扩展时，桌面软件仍可正常统计；浏览器时间暂不计入。</p></section></div></div>`;
}
function render() {
  updateChrome();
  if (!appState.data) return;
  const renderers = {overview:renderOverview,apps:renderApps,websites:renderWebsites,records:renderRecords,settings:renderSettings};
  $('#content').innerHTML = renderers[appState.page]();
  if(appState.page==='websites'){$('#site-domain').value=appState.siteDraft.domain;$('#site-category').value=appState.siteDraft.category;}
  appState.renderedConfig=JSON.stringify(appState.data.config || {});
}
async function refresh(forceRender = false) {
  if (appState.busy) { if(!forceRender)return;await new Promise(resolve=>setTimeout(resolve,100));return refresh(true); }
  appState.busy = true;
  try {
    appState.data = await api('get_state',params());
    appState.connected = true;
    updateChrome();
    const editing = ['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName);
    const changedConfig=appState.renderedConfig!==JSON.stringify(appState.data.config || {});
    const inspectingChart=appState.chartHover||!!document.activeElement?.closest?.('[data-chart-tip]');
    if (forceRender || (!editing && !inspectingChart && !$('#modal-root').children.length && (appState.page === 'overview' || appState.page === 'records' || changedConfig))) {
      const focused=document.activeElement;
      const focusAction=focused?.dataset?.action;
      const focusIdentity=Object.fromEntries(['action','value','id','domain'].map(key=>[key,focused?.dataset?.[key]]));
      render();
      if(!forceRender && focusAction) $$('[data-action]').find(button=>Object.entries(focusIdentity).every(([key,value])=>button.dataset[key]===value))?.focus({preventScroll:true});
    }
  } catch (error) {
    appState.connected = false;
    updateChrome();
    if (forceRender) {
      if (appState.data) toast(error.message,true);
      else $('#content').innerHTML = `<div class="loading-screen"><span style="color:#a4b1c7">${icon('link',34)}</span><h2>正在等待本机服务。</h2><p>${e(error.message)}</p><button class="btn btn-soft" style="margin-top:24px" data-action="retry">重新连接</button></div>`;
    }
  } finally { appState.busy = false; }
}
function closeModal() { appPicker.open=false;appPicker.request++;$('#modal-root').innerHTML = ''; }
function showModal(title,body,footer,wide = false,kind='generic') {
  if(kind!=='app-picker'){appPicker.open=false;appPicker.request++;}
  $('#modal-root').innerHTML = `<div class="modal-overlay"><section class="modal${wide ? ' wide' : ''}${kind==='app-picker'?' app-library':''}" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><h2 id="modal-title">${e(title)}</h2><button class="icon-button" data-action="close-modal" aria-label="关闭弹窗">${icon('close',17)}</button></div><div class="modal-body">${body}</div>${footer ? `<div class="modal-footer">${footer}</div>` : ''}</section></div>`;
  setTimeout(()=>$('.modal input:not([type=checkbox]),.modal .btn,.modal-head .icon-button')?.focus(),30);
}
function confirmAction(title,description,action,attributes = '') {
  showModal(title,`<p class="modal-description">${e(description)}</p>`,`<button class="btn" data-action="close-modal">取消</button><button class="btn btn-danger" data-action="${action}" ${attributes}>确认${title.startsWith('删除') ? '删除' : title.startsWith('退出') ? '退出' : '移除'}</button>`);
}
function pickerCandidates(){
  const needle=appPicker.search.trim().toLocaleLowerCase();
  return appPicker.apps.filter(app=>(appPicker.filter!=='recommended'||app.suggested)&&(!needle||[app.name,app.publisher,app.exe,app.path,...(Array.isArray(app.aliases)?app.aliases:[])].filter(Boolean).join(' ').toLocaleLowerCase().includes(needle)));
}
function pickerRow(app){
  const existing=(appState.data?.config?.apps||[]).find(item=>isSameApp(item,app));
  const blocked=appBlockedReason(app),saving=appPicker.savingIds.has(String(app.id));
  const resolve=!existing&&!!blocked&&canResolveApp(app),browser=isBrowserApp(app);
  const detail=existing?(existing.enabled===false?'已添加 · 已停用，可在软件列表中启用':'已添加到学习统计'):blocked||categoryName(app.category);
  const metadata=[app.publisher,app.version].filter(Boolean).join(' · ');
  const disabled=!!existing||(!!blocked&&!resolve)||saving;
  const state=saving?'<span class="picker-mini-loader"></span><span>添加中</span>':existing?`${icon('check',16)}<span>已添加</span>`:resolve?`${icon('folder',16)}<span>选择程序</span>`:blocked?`${icon(browser?'websites':'info',16)}<span>${browser?(supportsBrowserExtension(app)?'使用扩展':'未支持'):'不可计时'}</span>`:`${icon('plus',16)}<span>添加</span>`;
  return `<button type="button" class="app-picker-row${existing?' is-added':''}${blocked&&!existing?' is-blocked':''}${resolve?' is-resolvable':''}" data-action="${resolve?'resolve-installed-app':'add-installed-app'}" data-id="${e(app.id)}" ${disabled?'disabled':''} aria-label="${e(`${app.name}，${detail}${resolve?'，选择主程序后添加':''}`)}" title="${e([app.name,metadata,app.path||app.exe,detail].filter(Boolean).join('\n'))}">${appIcon(app)}<span class="picker-app-copy"><strong>${e(app.name||app.exe||'未命名应用')}</strong>${metadata?`<span class="picker-app-meta">${e(metadata)}</span>`:''}<span class="picker-app-detail">${e(detail)}</span></span><span class="picker-row-state">${state}</span></button>`;
}
function updatePickerResults(){
  if(!appPicker.open)return;
  const list=$('#app-picker-results');if(!list)return;
  const candidates=pickerCandidates();
  const count=$('#app-picker-count');if(count)count.textContent=appPicker.loading?'正在读取本机应用…':`${candidates.length} 项${appPicker.search||appPicker.filter==='recommended'?` / 共 ${appPicker.apps.length} 项`:''} · 名称排序`;
  $$('.modal [data-action="picker-refresh"]').forEach(button=>button.disabled=appPicker.loading||appPicker.savingIds.size>0);
  $$('.modal [data-action="browse-app"]').forEach(button=>button.disabled=appPicker.savingIds.size>0);
  $$('[data-action="picker-filter"]').forEach(button=>{const active=button.dataset.value===appPicker.filter;button.classList.toggle('active',active);button.setAttribute('aria-pressed',String(active));});
  const announcement=$('#app-picker-announcement');if(announcement)announcement.textContent=appPicker.lastAdded?`已添加 ${appPicker.lastAdded}。可以继续添加其他软件。`:'';
  if(appPicker.loading){list.innerHTML='<div class="loading-inline"><div class="loader"></div>正在读取已安装应用和开始菜单…</div>';return;}
  if(appPicker.error){list.innerHTML=`<div class="picker-error"><div class="error-panel">${e(appPicker.error)}</div><p>暂时无法列出本机应用，你仍可手动选择 .exe 文件。</p><button class="btn btn-soft" data-action="picker-refresh">重新读取</button></div>`;return;}
  const scrollTop=list.scrollTop;
  const visible=candidates.slice(0,appPicker.visibleCount),remaining=candidates.length-visible.length;
  list.innerHTML=candidates.length?visible.map(pickerRow).join('')+(remaining?`<div class="picker-more"><span>已显示 ${visible.length} / ${candidates.length} 项，搜索可查找全部应用</span><button class="btn btn-soft" data-action="picker-more">再显示 ${Math.min(PICKER_PAGE_SIZE,remaining)} 项</button></div>`:''):`<div class="picker-empty">${icon('search',28)}<strong>${appPicker.search?'没有找到匹配的软件':appPicker.filter==='recommended'?'暂未找到推荐学习软件':'暂未发现可列出的应用'}</strong><p>${appPicker.search?'试试名称、发布者或程序名，也可手动选择 .exe。':'可重新读取，或手动选择 .exe 文件。'}</p></div>`;
  list.scrollTop=scrollTop;
}
function loadMorePickerApps(){
  if(!appPicker.open||appPicker.loading||appPicker.error||appPicker.visibleCount>=pickerCandidates().length)return;
  appPicker.visibleCount+=PICKER_PAGE_SIZE;updatePickerResults();
}
function pickerShell(){
  return `<p class="modal-description">列出本机发现的全部应用。标有“添加”的项目可直接加入学习统计。</p><div class="picker-toolbar"><label class="search-box">${icon('search',16)}<input id="app-picker-search" placeholder="搜索名称、发布者或程序" aria-label="搜索本机应用" value="${e(appPicker.search)}" autocomplete="off" spellcheck="false"></label><button class="icon-button" data-action="picker-refresh" aria-label="重新读取本机应用" title="重新读取本机应用">${icon('scan',18)}</button></div><div class="picker-filter-row"><div class="segmented" role="group" aria-label="应用筛选"><button data-action="picker-filter" data-value="all" class="${appPicker.filter==='all'?'active':''}" aria-pressed="${appPicker.filter==='all'}">全部应用</button><button data-action="picker-filter" data-value="recommended" class="${appPicker.filter==='recommended'?'active':''}" aria-pressed="${appPicker.filter==='recommended'}">推荐学习软件</button></div><span id="app-picker-count" class="count-badge"></span></div><div class="picker-browser-note">${icon('websites',15)}<span>Chrome/Edge 通过扩展统计白名单网站与已授权的本地文件。</span><button class="btn-text" data-action="picker-websites">设置网站</button></div><div id="app-picker-announcement" class="picker-announcement" role="status"></div><div id="app-picker-results" class="app-picker-results" aria-label="已安装应用列表"></div>`;
}
async function openAppPicker(filter='all'){
  appPicker.open=true;appPicker.filter=filter==='recommended'?'recommended':'all';appPicker.search='';appPicker.visibleCount=PICKER_PAGE_SIZE;appPicker.lastAdded='';
  showModal('已安装应用',pickerShell(),`<span class="left-note">未找到主程序？可以手动指定。</span><button class="btn" data-action="browse-app">${icon('folder',14)}选择 .exe 文件</button><button class="btn btn-soft" data-action="close-modal">完成</button>`,true,'app-picker');
  const list=$('#app-picker-results');
  list.addEventListener('scroll',()=>{if(list.scrollHeight-list.scrollTop-list.clientHeight<320)loadMorePickerApps();},{passive:true});
  await loadInstalledApps();
}
async function loadInstalledApps(){
  if(!appPicker.open||appPicker.savingIds.size){updatePickerResults();return;}
  const request=++appPicker.request;appPicker.loading=true;appPicker.error='';updatePickerResults();
  try{
    const result=await api('list_installed_apps');
    if(!appPicker.open||request!==appPicker.request)return;
    const apps=Array.isArray(result)?result:(Array.isArray(result?.apps)?result.apps:[]),ids=new Set();
    appPicker.apps=apps.filter(app=>{
      if(!app||typeof app!=='object'||!app.id)return false;
      const id=String(app.id),path=appPathKey(app);if(ids.has(id))return false;ids.add(id);
      const data=safePngIcon(app.icon);if(data){appIconCache.set(id,data);if(path)appIconCache.set(path,data);}return true;
    }).sort((a,b)=>String(a.name||'').localeCompare(String(b.name||''),'zh-CN',{numeric:true,sensitivity:'base'})||String(a.id).localeCompare(String(b.id)));
  }catch(error){if(appPicker.open&&request===appPicker.request)appPicker.error=error.message||'读取本机应用失败。';}
  finally{if(appPicker.open&&request===appPicker.request){appPicker.loading=false;updatePickerResults();}}
}
async function addInstalledApp(id){
  if(!appPicker.open||appPicker.loading||appPicker.savingIds.has(String(id)))return;
  const app=appPicker.apps.find(item=>String(item.id)===String(id));if(!app)throw new Error('应用列表已更新，请重新选择。');
  const blocked=appBlockedReason(app);if(blocked)throw new Error(blocked+'。');
  const current=appState.data?.config?.apps||[];
  if(current.some(item=>isSameApp(item,app))){updatePickerResults();return;}
  appPicker.savingIds.add(String(app.id));updatePickerResults();
  const operation=appPicker.writeQueue.then(async()=>{
    const latest=appState.data?.config?.apps||[];
    if(latest.some(item=>isSameApp(item,app)))return;
    await persistApps([...latest,{...app,enabled:true}]);
    appPicker.lastAdded=app.name;toast(`已添加 ${app.name}。`);
  });
  appPicker.writeQueue=operation.catch(()=>{});
  try{
    await operation;
  }finally{appPicker.savingIds.delete(String(app.id));updatePickerResults();}
}
function manualModal() {
  showModal('手动修正学习时长',`<p class="modal-description">正数补记，负数扣减。修正会单独保留，不改写自动记录，之后可以删除。</p><form id="manual-form"><div class="form-grid"><div class="form-field"><label for="manual-date">日期</label><input class="text-input" id="manual-date" type="date" value="${dateKey()}" max="${dateKey()}" required></div><div class="form-field"><label for="manual-minutes">修正分钟数</label><input class="text-input" id="manual-minutes" type="number" step="0.1" placeholder="例如 30 或 -10" required></div><div class="form-field full"><label for="manual-name">记录名称</label><input class="text-input" id="manual-name" placeholder="例如：补记论文阅读" maxlength="100" required></div><div class="form-field full"><label for="manual-category">分类</label><select class="select-input" id="manual-category"><option value="research">论文研究</option><option value="coding">编程开发</option><option value="notes">笔记整理</option><option value="ai">AI 助手</option><option value="本地文件阅读">本地文件阅读</option><option value="other">其他学习</option></select></div></div><p class="field-note">手动修正不受三分钟空闲规则影响。负数扣减应与当天已记录的时长相符。</p></form>`,`<button class="btn" data-action="close-modal">取消</button><button class="btn btn-primary" data-action="save-manual">保存修正</button>`);
}
async function browseApp(candidate=null) {
  const selected = await api('browse_app');
  if (!selected) return;
  const app=candidate?{...selected,name:candidate.name||selected.name,category:candidate.category||selected.category}:selected;
  const sourceId=inventoryId(candidate?.id);if(sourceId)app.inventory_id=sourceId;
  const current=appState.data?.config?.apps||[],existing=current.find(item=>isSameApp(item,app));
  if(existing){
    if(sourceId&&!existing.inventory_id){await persistApps(current.map(item=>item===existing?{...item,inventory_id:sourceId}:item));updatePickerResults();}
    toast(existing.enabled===false?'这个软件已添加但已停用，可在学习软件列表中启用。':'这个软件已经在你的名单中。');return;
  }
  appState.browsedApp = app;
  showModal('添加学习软件',`<div class="form-grid"><div class="form-field full"><label for="new-app-name">显示名称</label><input class="text-input" id="new-app-name" value="${e(app.name)}" maxlength="80" required></div><div class="form-field full"><label for="new-app-category">分类</label><select class="select-input" id="new-app-category"><option value="coding">编程开发</option><option value="ai">AI 助手</option><option value="research">论文研究</option><option value="notes">笔记整理</option><option value="other">其他学习</option></select></div></div><p class="field-note" style="word-break:break-all;margin-top:20px">${e(app.path || app.exe)}</p>`,`<button class="btn" data-action="close-modal">取消</button><button class="btn btn-primary" data-action="save-browsed-app">添加软件</button>`);
}
async function persistApps(apps) {
  const clean=apps.map(serializableApp);await api('save_apps',clean);
  if(appState.data?.config)appState.data.config.apps=clean;
  await refresh(true);
}
async function persistSites(websites) { await api('save_websites',websites); await refresh(true); }
async function runAction(button) {
  const action = button.dataset.action;
  if (action === 'close-modal') { closeModal(); return; }
  button.disabled = true;
  try {
    switch (action) {
      case 'chart-group': appState.chartGroup=button.dataset.value==='category'?'category':'source';hideChartTooltip();render();break;
      case 'retry': await refresh(true); break;
      case 'range': appState.range = button.dataset.value; if (!appState.start) appState.start = dateKey(); if (!appState.end) appState.end = dateKey(); await refresh(true); break;
      case 'apply-range': {
        const start = $('#range-start').value,end = $('#range-end').value;
        if (!start || !end || start>end) throw new Error('请填写有效的起止日期，开始日期不能晚于结束日期。');
        StudyCharts.buildCalendar([],[],{range:'custom',today:dateKey(),start,end});
        if(end>dateKey())throw new Error('自定义范围只查看已发生的记录，结束日期不能晚于今天。');
        appState.start=start;appState.end=end;await refresh(true);break;
      }
      case 'go-settings': location.hash='settings'; break;
      case 'export': { const result=await api('export_csv',params()); if(result?.ok === false || result?.cancelled) break; if(result?.ok || result?.path) toast('CSV 已导出'+(result.path ? `：${result.path}` : '。')); break; }
      case 'scan': await openAppPicker('recommended');break;
      case 'open-app-picker': await openAppPicker('all');break;
      case 'picker-refresh': await loadInstalledApps();break;
      case 'picker-filter': appPicker.filter=button.dataset.value==='recommended'?'recommended':'all';appPicker.visibleCount=PICKER_PAGE_SIZE;updatePickerResults();$('#app-picker-results').scrollTop=0;break;
      case 'picker-more': loadMorePickerApps();break;
      case 'add-installed-app': await addInstalledApp(button.dataset.id);break;
      case 'resolve-installed-app': {const app=appPicker.apps.find(item=>String(item.id)===String(button.dataset.id));if(!app||!canResolveApp(app))throw new Error('此项目不能手动指定主程序。');if(appPicker.savingIds.size)throw new Error('正在保存软件，请稍后再选择程序。');await browseApp(app);break;}
      case 'picker-websites': closeModal();location.hash='websites';break;
      case 'browse-app': if(appPicker.savingIds.size)throw new Error('正在保存已选择的软件，请稍后再手动添加。');await browseApp();break;
      case 'save-browsed-app': {
        const name=$('#new-app-name').value.trim();if(!name)throw new Error('请填写软件名称。');
        const app={...appState.browsedApp,name,category:$('#new-app-category').value,enabled:true};
        await persistApps([...(appState.data?.config?.apps || []),app]);closeModal();toast('已添加学习软件。');break;
      }
      case 'toggle-app': await persistApps((appState.data?.config?.apps || []).map(app=>String(app.id)===button.dataset.id?{...app,enabled:!app.enabled}:app));break;
      case 'remove-app': {const app=(appState.data?.config?.apps || []).find(app=>String(app.id)===button.dataset.id);confirmAction('移除学习软件',`从名单中移除“${app?.name || ''}”？已有学习记录会保留。`,'confirm-remove-app',`data-id="${e(button.dataset.id)}"`);break;}
      case 'confirm-remove-app': await persistApps((appState.data?.config?.apps || []).filter(app=>String(app.id)!==button.dataset.id));closeModal();toast('已移除软件，历史记录已保留。');break;
      case 'toggle-site': await persistSites((appState.data?.config?.websites || []).map(site=>site.domain===button.dataset.domain?{...site,enabled:site.enabled===false}:site));break;
      case 'remove-site': confirmAction('移除学习网站',`从白名单中移除 ${button.dataset.domain}？已有记录会保留。`,'confirm-remove-site',`data-domain="${e(button.dataset.domain)}"`);break;
      case 'confirm-remove-site': await persistSites((appState.data?.config?.websites || []).filter(site=>site.domain!==button.dataset.domain));closeModal();toast('已移除网站，历史记录已保留。');break;
      case 'manual': manualModal();break;
      case 'save-manual': {
        const form=$('#manual-form');if(!form.reportValidity())break;
        const minutes=Number($('#manual-minutes').value);if(!Number.isFinite(minutes)||minutes===0)throw new Error('请输入非零的有效分钟数。');
        const name=$('#manual-name').value.trim();if(!name)throw new Error('请填写记录名称。');
        const manualDate=$('#manual-date').value;
        StudyCharts.buildCalendar([],[],{range:'custom',today:dateKey(),start:manualDate,end:manualDate});
        if(manualDate>dateKey())throw new Error('只能修正今天或过去的记录，不能填写未来日期。');
        await api('add_manual',{date:manualDate,minutes,name,category:$('#manual-category').value});closeModal();await refresh(true);toast('手动修正已保存。');break;
      }
      case 'delete-manual': confirmAction('删除手动修正','删除后会恢复这条修正前的统计结果。自动记录不会受影响。','confirm-delete-manual',`data-id="${e(button.dataset.id)}"`);break;
      case 'confirm-delete-manual': await api('delete_manual',button.dataset.id);closeModal();await refresh(true);toast('手动修正已删除。');break;
      case 'autostart': await api('set_autostart',!appState.data?.config?.autostart);await refresh(true);toast(appState.data?.config?.autostart?'已启用登录自启。':'已关闭登录自启。');break;
      case 'open-data': await api('open_data_folder');break;
      case 'open-extension': await api('open_extension_folder');break;
      case 'show-token': appState.browserSetup=appState.browserSetup?null:await api('get_browser_setup');render();break;
      case 'copy-token': {
        const token=appState.browserSetup?.token;if(!token)break;
        let copied=false;
        try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(token);copied=true;}}catch(_error){}
        if(!copied){const textarea=document.createElement('textarea');textarea.value=token;textarea.style.position='fixed';textarea.style.opacity='0';document.body.append(textarea);textarea.select();copied=document.execCommand('copy');textarea.remove();}
        if(!copied)throw new Error('复制未成功，请选中配对码手动复制。');toast('配对码已复制，请粘贴到浏览器扩展中。');break;
      }
      case 'quit': confirmAction('退出程序','退出后将停止统计，尚未确认的片段会丢弃。下次打开程序后继续记录。','confirm-quit');break;
      case 'confirm-quit': await api('quit_app');break;
    }
  } catch(error) {toast(error.message || String(error),true);} finally { if(button.isConnected)button.disabled=false; }
}
document.addEventListener('click',event=>{const button=event.target.closest('[data-action]');if(button&&!button.disabled)runAction(button);});
$('#pause-button').addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;try{await api('set_paused',!appState.data?.status?.paused);await refresh(true);}catch(error){toast(error.message,true);}finally{button.disabled=false;}});
document.addEventListener('submit',async event=>{
  if(event.target.id!=='add-site-form')return;
  event.preventDefault();
  const submit=event.target.querySelector('button[type=submit]');submit.disabled=true;
  try{
    const raw=$('#site-domain').value.trim().toLowerCase().replace(/^https?:\/\//,'').replace(/\/$/,'');
    let domain;
    try{const url=new URL(`https://${raw}`);if(url.pathname!=='/'||url.search||url.hash||url.port||url.username||url.password)throw new Error();domain=url.hostname;}catch(_error){throw new Error('请只填写域名，不包含网址路径、端口或查询参数。');}
    if(!domain.includes('.')||domain.startsWith('.')||domain.endsWith('.'))throw new Error('请输入有效域名，例如 arxiv.org。');
    const websites=appState.data?.config?.websites || [];
    if(websites.some(site=>site.domain===domain))throw new Error('这个网站已经在白名单中。');
    await api('save_websites',[...websites,{domain,category:$('#site-category').value,enabled:true}]);appState.siteDraft.domain='';await refresh(true);toast(`已添加 ${domain}。`);
  }catch(error){toast(error.message,true);}finally{if(submit.isConnected)submit.disabled=false;}
});
document.addEventListener('input',event=>{
  if(event.target.id==='site-domain')appState.siteDraft.domain=event.target.value;
  if(event.target.id==='app-search'){appState.appSearch=event.target.value;const apps=appState.data?.config?.apps||[];$('#app-list').innerHTML=renderAppRows(apps.filter(app=>`${app.name} ${app.path||''} ${app.exe||''}`.toLowerCase().includes(appState.appSearch.toLowerCase())),apps.length);}
  if(event.target.id==='site-search'){appState.siteSearch=event.target.value;const websites=appState.data?.config?.websites||[];$('#website-list').innerHTML=renderWebsiteRows(websites.filter(site=>site.domain.toLowerCase().includes(appState.siteSearch.toLowerCase())),websites.length);}
  if(event.target.id==='app-picker-search'){appPicker.search=event.target.value;appPicker.visibleCount=PICKER_PAGE_SIZE;updatePickerResults();$('#app-picker-results').scrollTop=0;}
});
document.addEventListener('change',event=>{if(event.target.id==='site-category')appState.siteDraft.category=event.target.value;});
document.addEventListener('error',event=>{if(event.target?.hasAttribute?.('data-app-icon'))event.target.remove();},true);
function showChartTooltip(target){
  const tooltip=$('#chart-tooltip');if(!tooltip||!target?.dataset.chartTip)return;
  tooltip.textContent=target.dataset.chartTip;tooltip.hidden=false;
  const box=target.getBoundingClientRect(),width=tooltip.offsetWidth;
  const middle=Math.max(width/2+10,Math.min(window.innerWidth-width/2-10,box.left+box.width/2));
  tooltip.style.left=`${middle}px`;tooltip.style.top=`${Math.max(tooltip.offsetHeight+12,box.top-8)}px`;
}
function hideChartTooltip(){const tooltip=$('#chart-tooltip');if(tooltip)tooltip.hidden=true;appState.chartHover=false;}
document.addEventListener('mouseover',event=>{const target=event.target.closest?.('[data-chart-tip]');if(target){appState.chartHover=true;showChartTooltip(target);}});
document.addEventListener('mouseout',event=>{const target=event.target.closest?.('[data-chart-tip]');if(target&&!target.contains(event.relatedTarget))hideChartTooltip();});
document.addEventListener('focusin',event=>{const target=event.target.closest?.('[data-chart-tip]');if(target)showChartTooltip(target);});
document.addEventListener('focusout',event=>{if(event.target.closest?.('[data-chart-tip]'))hideChartTooltip();});
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'){hideChartTooltip();closeModal();if(appState.browserSetup){appState.browserSetup=null;if(appState.page==='settings')render();}}
  if(event.key==='Tab'&&$('.modal')){const focusable=$$('button:not(:disabled),input:not(:disabled),select:not(:disabled),a[href]',$('.modal')).filter(node=>!node.hidden);const first=focusable[0],last=focusable.at(-1);if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}
});
function onNavigate(){const key=location.hash.slice(1);appState.page=pageNames[key]?key:'overview';appState.browserSetup=null;hideChartTooltip();closeModal();window.scrollTo(0,0);render();if(appState.connected)refresh(true);}
window.addEventListener('hashchange',onNavigate);
let started=false;
async function start(){if(started)return;started=true;appState.page=pageNames[location.hash.slice(1)]?location.hash.slice(1):'overview';appState.start=dateKey();appState.end=dateKey();$('#demo-banner').hidden=!DEMO;updateChrome();await refresh(true);setInterval(()=>refresh(false),2000);}
window.addEventListener('pywebviewready',start);

// Explicit opt-in visual demo, isolated from the real native bridge.
const demoConfig={apps:[{id:'demo-codex',name:'Codex',path:'示例应用 / Codex.exe',exe:'Codex.exe',category:'ai',enabled:true},{id:'demo-vscode',name:'Visual Studio Code',path:'示例应用 / Code.exe',exe:'Code.exe',category:'coding',enabled:true},{id:'demo-zotero',name:'Zotero',path:'示例应用 / zotero.exe',exe:'zotero.exe',category:'research',enabled:true},{id:'demo-obsidian',name:'Obsidian',path:'示例应用 / Obsidian.exe',exe:'Obsidian.exe',category:'notes',enabled:true}],websites:[{domain:'arxiv.org',category:'research',enabled:true},{domain:'github.com',category:'coding',enabled:true},{domain:'chatgpt.com',category:'ai',enabled:true},{domain:'docs.python.org',category:'docs',enabled:true}],autostart:true};
let demoPaused=false;
function demoReport(options={range:'today'}) {
  const today=dateKey();
  const calendar=StudyCharts.buildCalendar([],[],{...options,today});
  const names=[['demo-vscode','Visual Studio Code','app','coding',5040],['demo-codex','Codex','app','ai',3780],['demo-zotero','Zotero','app','research',2280],['arxiv.org','arxiv.org','website','research',1320],['demo-obsidian','Obsidian','app','notes',600],['file:edge:pdf','Edge · 本地 PDF','document','本地文件阅读',300]];
  const daily=[],sessions=[],items=new Map();
  let ident=0,total=0,pending=0;
  for(const day of calendar.days){
    if(day.is_future)continue;
    const dateNumber=Number(day.date.slice(-2));
    const automatic=day.is_today?13320:dateNumber%8===0?0:[7200,9840,5400,16200,11100,8760,13320][dateNumber%7];
    let allocated=0,cursor=new Date(`${day.date}T08:00:00+08:00`).getTime()/1000;
    for(let index=0;index<names.length;index++){
      const [id,name,kind,category,weight]=names[index];
      const seconds=index===names.length-1?automatic-allocated:Math.floor(automatic*weight/13320);allocated+=seconds;
      if(!seconds)continue;
      const source={source_id:id,name,kind,category,manual:false,date:day.date};
      const provisional=day.is_today&&index===0?60:0;
      sessions.push({...source,id:++ident,start:cursor,end:cursor+seconds-provisional,seconds:seconds-provisional,pending:false});
      cursor+=seconds-provisional;
      if(provisional){sessions.push({...source,id:`pending-demo`,start:cursor,end:cursor+provisional,seconds:provisional,pending:true});cursor+=provisional;pending+=provisional;}
      const item=items.get(id)||{id,name,kind,category,seconds:0};item.seconds+=seconds;items.set(id,item);
    }
    const correction=day.is_today?600:0;
    if(day.is_today){
      const stamp=new Date(`${day.date}T00:00:00+08:00`).getTime()/1000;
      sessions.push({id:++ident,source_id:'manual:demo:add',name:'补记阅读',kind:'manual',category:'research',seconds:900,start:stamp,end:stamp,manual:true,pending:false,date:day.date});
      sessions.push({id:++ident,source_id:'manual:demo:subtract',name:'修正误计',kind:'manual',category:'research',seconds:-300,start:stamp,end:stamp,manual:true,pending:false,date:day.date});
    }
    daily.push({date:day.date,seconds:automatic+correction});total+=automatic+correction;
  }
  return {total_seconds:total,confirmed_seconds:total-pending,pending_seconds:pending,items:[...items.values()],daily,sessions:sessions.sort((a,b)=>b.start-a.start)};
}
const demoApi={
  get_state:async(options)=>({version:'1.3.0 · 演示',config:demoConfig,status:{paused:demoPaused,idle_seconds:38,state:'active',current_name:'Visual Studio Code',browser_connected:true},report:demoReport(options)}),
  set_paused:async value=>{demoPaused=value;return{ok:true};},scan_apps:async()=>demoConfig.apps,list_installed_apps:async()=>[...demoConfig.apps.map(app=>({...app,suggested:true})),{id:'demo-reader',name:'示例阅读器',path:'C:\\Demo\\Reader.exe',exe:'Reader.exe',category:'reading',suggested:true,enabled:false}],save_apps:async apps=>{demoConfig.apps=apps;return{ok:true};},browse_app:async()=>null,save_websites:async sites=>{demoConfig.websites=sites;return{ok:true};},add_manual:async()=>{throw new Error('演示界面不保存记录。');},delete_manual:async()=>{throw new Error('演示界面不修改记录。');},export_csv:async()=>{throw new Error('演示界面不导出数据。');},set_autostart:async value=>{demoConfig.autostart=value;return{ok:true};},get_browser_setup:async()=>({token:'DEMO-ONLY-NOT-A-REAL-TOKEN',port:47831,extension_path:'演示目录'}),open_data_folder:async()=>{throw new Error('请在桌面程序中打开本机目录。');},open_extension_folder:async()=>{throw new Error('请在桌面程序中打开扩展目录。');},quit_app:async()=>{throw new Error('此处是演示界面。');}
};
if(DEMO)start();else if(window.pywebview?.api)start();else setTimeout(()=>{if(!started){$('#content').innerHTML='<div class="loading-screen"><span style="color:#a4b1c7">'+icon('apps',36)+'</span><h2>请从桌面程序打开。</h2><p>学习记录由本机服务提供，单独打开页面不会启动统计。</p></div>';}},5000);
