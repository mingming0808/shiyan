/* ===========================================================
   classroom.js —— ClassFlow 课堂互动系统（可运行主应用）
   围绕题目「1.1 情境设定」中的能力构建：
     名单导入与校验(A1) · 考勤标记 · 云端弹幕(A2) · 教师摘要鉴权(A3)
     发题/答题/统计增强(A4) · 数据入仓 + 可复现随机点名(A5)
   依赖（按加载顺序）：
     lib/sha256.js lib/roster-validator.js lib/stats.js lib/archive.js
     mock-cloud.js（本地云端，与 classflow-cloud.js 同接口）
   说明：考试期间禁止写线上生产数据，故默认走 mock-cloud（localStorage）。
   =========================================================== */
(function(){
  "use strict";

  var cloud = window.ClassFlowCloud;
  var ROSTER_KEY = "isad_classflow_roster_v1";
  var ROOM_KEY = "isad_classflow_room_v1";   // 教师设置的课堂号（学生端自动同步）
  var STATUS = ["正常", "请假", "缺勤", "迟到", "早退", "其他"];

  /* ---------------- 通用工具 ---------------- */
  function esc(v){
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function trim(v){ return String(v == null ? "" : v).trim(); }
  function byId(id){ return document.getElementById(id); }
  function isTeacher(){
    var id = cloud && cloud.getIdentity();
    return !!(id && id.role === "teacher");
  }
  function ident(){ return cloud && cloud.getIdentity(); }

  var toastTimer = null;
  function toast(msg, kind){
    var t = byId("toast");
    if(!t) return;
    t.textContent = msg;
    t.className = "toast show" + (kind ? " toast-" + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ t.className = "toast"; }, 2600);
  }
  function download(name, text, mime){
    try {
      var blob = new Blob([text], {type: mime || "application/json;charset=utf-8"});
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function(){ URL.revokeObjectURL(url); }, 1500);
      return true;
    } catch(e){ toast("下载失败：" + e.message, "error"); return false; }
  }

  /* ---------------- 状态 ---------------- */
  var state = {
    roster: {课程:"信息系统分析与设计", 更新时间:"", 学生:[]},
    parsed: null,
    mapping: {},
    dmList: [],
    qList: [],
    questions: {},        // qid -> question（含 options / answer_index）
    answered: {},         // qid -> true（本机去重提示）
    lastDm: 0, lastQ: 0,
    seenDm: Object.create(null), seenQ: Object.create(null),
    pollStops: [],
    currentQ: 0,
    statsQid: 0,
    rollResult: null,
    section: "",
    netDegraded: false,
    simTimer: null,        // 自动模拟学生弹幕定时器
    simOn: false,          // 自动模拟开关
    simCount: 0,           // 已模拟条数
    quizTimer: null,       // 答题倒计时定时器
    expiredNotified: {},   // qid -> true，超时提示只触发一次
    studentStatsVer: 0,    // 学生答题统计异步渲染版本号（防竞态）
    dmSyncTicks: 0         // 弹幕可见性校准计数（跨端同步隐藏状态）
  };

  /* ---------------- 答题时限工具 ---------------- */
  function qRemaining(q){
    if(!q || !q.deadline) return null;         // null = 不限时
    return Math.max(0, Math.ceil((Date.parse(q.deadline) - Date.now()) / 1000));
  }
  function qExpired(q){
    var r = qRemaining(q);
    return r !== null && r <= 0;
  }
  function qLimitText(q){
    if(!q || !q.deadline) return "不限时";
    var sec = q.duration_sec || Math.round((Date.parse(q.deadline) - Date.parse(q.created_at)) / 1000);
    var left = qRemaining(q);
    return "限时 " + sec + " 秒 · " + (left > 0 ? "剩余 " + left + " 秒" : "已截止");
  }

  /* ---------------- 名单解析（A1 前置） ---------------- */
  function parseCsvLine(line){
    var out = [], cur = "", q = false;
    for(var i = 0; i < line.length; i++){
      var c = line.charAt(i);
      if(q){
        if(c === '"'){ if(line.charAt(i+1) === '"'){ cur += '"'; i++; } else q = false; }
        else cur += c;
      } else {
        if(c === '"') q = true;
        else if(c === ','){ out.push(cur); cur = ""; }
        else cur += c;
      }
    }
    out.push(cur);
    return out;
  }
  function parseRosterText(text){
    text = String(text == null ? "" : text).replace(/^\uFEFF/, "").trim();
    if(!text) return {header:[], rows:[]};
    if(/^[\[{]/.test(text)){
      try {
        var data = JSON.parse(text);
        var arr = Array.isArray(data) ? data : (data.学生 || data.students || data.rows || []);
        if(!arr.length) return {header:[], rows:[]};
        var keys = Object.keys(arr[0]);
        return {
          header: keys.slice(),
          rows: arr.map(function(o){ return keys.map(function(k){ return o[k] == null ? "" : String(o[k]); }); })
        };
      } catch(e){ /* 非 JSON，按文本继续 */ }
    }
    var lines = text.split(/\r?\n/).filter(function(l){ return l.trim(); });
    if(!lines.length) return {header:[], rows:[]};
    var first = lines[0];
    var delim = first.indexOf("\t") > -1 ? "tab" : (first.indexOf(",") > -1 ? "comma" : "space");
    function split(line){
      if(delim === "tab") return line.split("\t");
      if(delim === "comma") return parseCsvLine(line);
      return line.trim().split(/\s{2,}/);
    }
    return { header: split(lines[0]).map(function(h){ return trim(h); }), rows: lines.slice(1).map(split) };
  }
  function guessMapping(header){
    var alias = {
      "序号":["序号","no","编号","#"], "学号":["学号","sid","id","考号"],
      "姓名":["姓名","name","学生","学生姓名"], "专业":["专业","major","院系","班级"],
      "状态":["状态","考勤","出勤","status"], "备注":["备注","说明","remark","note"]
    };
    var map = {};
    header.forEach(function(h, i){
      var hl = String(h).toLowerCase().replace(/\s/g, "");
      Object.keys(alias).forEach(function(k){
        if(map[k] !== undefined) return;
        alias[k].some(function(a){ if(hl === a.toLowerCase()){ map[k] = i; return true; } return false; });
      });
    });
    if(map["学号"] === undefined && map["姓名"] === undefined){ map["学号"] = 0; map["姓名"] = 1; }
    return map;
  }

  /* ---------------- 名单存储 ---------------- */
  function loadRoster(){
    try {
      var raw = localStorage.getItem(ROSTER_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      if(obj && Array.isArray(obj.学生)) state.roster = obj;
    } catch(e){}
    if(!state.roster.学生.length){
      // 内置演示名单（虚构学号，仅用于课堂演示）
      state.roster = {课程:"信息系统分析与设计", 更新时间:"2026-12-18", 学生:[
        {序号:1,学号:"20240001",姓名:"张敏",专业:"信息资源管理",状态:"正常",备注:""},
        {序号:2,学号:"20240002",姓名:"李然",专业:"档案学",状态:"正常",备注:""},
        {序号:3,学号:"20240003",姓名:"王哲",专业:"图书馆学",状态:"请假",备注:"病假"}
      ]};
      saveRoster();
    }
  }
  function saveRoster(){
    try { localStorage.setItem(ROSTER_KEY, JSON.stringify(state.roster)); } catch(e){}
  }

  /* ---------------- 课堂号（教师设置并保存，学生自动同步） ---------------- */
  function loadSavedRoom(){
    try { return trim(localStorage.getItem(ROOM_KEY)) || ""; } catch(e){ return ""; }
  }
  function saveRoom(room){
    try { localStorage.setItem(ROOM_KEY, trim(room)); } catch(e){}
  }
  function refreshEnterHints(){
    var isT = byId("inRole") && byId("inRole").value === "teacher";
    var ctl = byId("codeTeacherOnly");
    if(ctl) ctl.hidden = !isT;
    var hint = byId("roomHint");
    if(hint) hint.textContent = isT
      ? "教师可自行设置课堂号，保存后学生端会自动同步（同一浏览器/同一地址）。"
      : "课堂号由教师设置并自动带出；若教师另行公布，请手动改成对应的号。";
    if(isT) refreshCodeStatus();
  }

  /* ---------------- 教师口令自设置 ---------------- */
  function refreshCodeStatus(){
    var el = byId("codeStatus");
    if(!el) return;
    el.textContent = cloud.hasCustomTeacherCode() ? "✓ 已设置自定义口令（摘要已存本机）" : "当前为默认演示口令";
  }
  function openSetCode(){
    byId("newCode").value = "";
    byId("newCode2").value = "";
    byId("codeDigestHint").textContent = cloud.hasCustomTeacherCode() ? "已有自定义口令，保存新口令将覆盖。" : "";
    byId("setCodeModal").hidden = false;
  }
  function closeSetCode(){ byId("setCodeModal").hidden = true; }
  function saveCode(){
    var a = byId("newCode").value, b = byId("newCode2").value;
    if(trim(a).length < 4){ toast("口令至少 4 个字符", "error"); return; }
    if(a !== b){ toast("两次输入的口令不一致", "error"); return; }
    try {
      var prefix = cloud.setTeacherCode(a);
      byId("inCode").value = trim(a);
      byId("codeDigestHint").textContent = "已保存，摘要前缀：" + prefix + "…（明文未落盘）";
      refreshCodeStatus();
      closeSetCode();
      toast("教师口令已设置，可用它进入教师端", "ok");
    } catch(e){ toast(e.message || "设置失败", "error"); }
  }
  function resetCode(){
    cloud.clearCustomTeacherCode();
    byId("codeDigestHint").textContent = "已恢复默认演示口令。";
    refreshCodeStatus();
    toast("已恢复默认演示口令", "ok");
  }

  /* ---------------- 进入 / 退出课堂 ---------------- */
  function doEnter(){
    var role = byId("inRole").value;
    var name = trim(byId("inName").value);
    var room = trim(byId("inRoom").value) || "ISAD-DEMO";
    if(!name){ toast("请输入昵称", "error"); return; }
    // 教师与学生均校验教师口令：教师端鉴权，学生端作为课堂准入口令
    if(!cloud.checkTeacherCode(byId("inCode").value)){
      toast("教师口令不正确（校验失败）", "error"); return;
    }
    if(role === "teacher") saveRoom(room);
    cloud.setIdentity(role, room, name);
    if(role === "teacher") cloud.issueOneTimeCode();
    enterApp();
    toast("已进入课堂：" + room + " · " + (role === "teacher" ? "教师端" : "学生端"));
  }
  function doExit(){
    stopSim();
    state.pollStops.forEach(function(s){ try{ s(); }catch(e){} });
    state.pollStops = [];
    cloud.clearIdentity();
    byId("appView").hidden = true;
    byId("enterView").hidden = false;
    byId("identityChip").textContent = "未进入课堂";
    byId("exitBtn").hidden = true;
  }
  function enterApp(){
    var id = ident();
    byId("enterView").hidden = true;
    byId("appView").hidden = false;
    byId("exitBtn").hidden = false;
    byId("identityChip").textContent = (id.role === "teacher" ? "教师" : "学生") + " · " + id.nickname + " · " + id.room;
    buildNav();
    showSection(isTeacher() ? "roster" : "sdanmaku");
    startSync();
  }

  /* ---------------- 导航与分区 ---------------- */
  function navDefs(){
    if(isTeacher()){
      return [
        ["roster", "名单与考勤"], ["danmaku", "弹幕互动"], ["quiz", "随堂测验"],
        ["stats", "答题统计"], ["archive", "数据入仓"], ["rollcall", "公平点名"], ["security", "安全边界"]
      ];
    }
    return [["sdanmaku", "弹幕上墙"], ["squiz", "随堂答题"], ["sstats", "答题统计"], ["sstatus", "我的状态"]];
  }
  function buildNav(){
    var nav = byId("sideNav");
    nav.innerHTML = navDefs().map(function(d, i){
      return '<button class="nav-item' + (i === 0 ? " active" : "") + '" data-section="' + d[0] + '">' +
        '<span class="nav-dot"></span>' + d[1] + "</button>";
    }).join("");
  }
  function showSection(name){
    state.section = name;
    var items = byId("sideNav").querySelectorAll(".nav-item");
    for(var i = 0; i < items.length; i++){
      items[i].classList.toggle("active", items[i].getAttribute("data-section") === name);
    }
    var render = {
      roster: renderRoster, danmaku: function(){ renderDanmaku(false); }, sdanmaku: function(){ renderDanmaku(true); },
      quiz: renderQuiz, squiz: renderStudentQuiz, stats: renderStatsHub,
      archive: renderArchive, rollcall: renderRollcall, security: renderSecurity,
      sstats: renderStudentStats, sstatus: renderStudentStatus
    };
    (render[name] || function(){})();
    startQuizTicker();
  }

  /* ---------------- 分区：名单与考勤（A1） ---------------- */
  /** 根据当前名单实时计算考勤统计条（供整页渲染与局部刷新共用） */
  function statusChipsHtml(){
    var students = state.roster.学生 || [];
    var statusCount = {};
    STATUS.forEach(function(s){ statusCount[s] = 0; });
    students.forEach(function(s){ if(statusCount[s.状态] !== undefined) statusCount[s.状态]++; });
    return STATUS.map(function(s){
      return '<span class="chipstat">' + s + ' <b>' + statusCount[s] + "</b></span>";
    }).join("");
  }
  function rosterMetaHtml(){
    return (state.roster.学生 || []).length + " 人 · 更新于 " + esc(state.roster.更新时间);
  }
  function renderRoster(){
    var students = state.roster.学生 || [];

    var rows = students.map(function(s, i){
      var opts = STATUS.map(function(st){
        return '<option value="' + st + '"' + (s.状态 === st ? " selected" : "") + ">" + st + "</option>";
      }).join("");
      return "<tr>" +
        '<td class="cell-idx">' + (i + 1) + "</td>" +
        "<td>" + esc(s.学号) + "</td><td>" + esc(s.姓名) + "</td><td>" + esc(s.专业) + "</td>" +
        '<td><select class="sel-status" data-idx="' + i + '" aria-label="考勤状态">' + opts + "</select></td>" +
        '<td><input class="inp-remark" data-idx="' + i + '" value="' + esc(s.备注) + '" placeholder="备注" aria-label="备注"></td>' +
        "</tr>";
    }).join("");

    byId("mainPanel").innerHTML =
      '<div class="page-head"><div><h2>名单与考勤</h2><p class="sub">导入时校验重复 / 非法学号，考勤状态可标记并保存到本地，纳入数据入仓。</p></div>' +
        '<button class="btn primary" data-act="openImport">+ 导入名单</button></div>' +
      '<div class="chips" id="statusChips">' + statusChipsHtml() + '</div>' +
      '<div class="card"><div class="card-bar"><b>选课名单</b><span class="muted" id="rosterMeta">' + rosterMetaHtml() + "</span></div>" +
        '<div class="table-wrap"><table class="table"><thead><tr><th>#</th><th>学号</th><th>姓名</th><th>专业</th><th>考勤状态</th><th>备注</th></tr></thead>' +
        "<tbody>" + (rows || '<tr><td colspan="6" class="empty">暂无名单，点击「导入名单」开始</td></tr>') + "</tbody></table></div></div>" +
      '<div class="card tip"><b>数据质量规则</b><p>学号须为 8–12 位数字；重复学号保留首次出现；专业为空自动填「未填写」。导入预览会逐行标注跳过原因。</p></div>';
  }

  function openImport(){
    byId("importText").value = "";
    byId("previewBox").innerHTML = "";
    byId("importModal").hidden = false;
    setTimeout(function(){ byId("importText").focus(); }, 50);
  }
  function closeImport(){ byId("importModal").hidden = true; }

  function doParsePreview(){
    var parsed = parseRosterText(byId("importText").value);
    if(!parsed.rows.length){ toast("未识别到数据行", "error"); return; }
    state.parsed = parsed;
    state.mapping = guessMapping(parsed.header);
    var keys = ["序号","学号","姓名","专业","状态","备注"];
    var selects = parsed.header.map(function(h, i){
      return '<select data-col="' + i + '" aria-label="第' + (i + 1) + '列">' +
        '<option value="">不使用</option>' + keys.map(function(k){
          return '<option value="' + k + '"' + (state.mapping[k] === i ? " selected" : "") + ">" + k + "</option>";
        }).join("") + "</select>";
    }).join("");
    renderPreview();
    byId("previewBox").innerHTML =
      '<div class="prev-head">识别到 ' + parsed.rows.length + " 行 · 确认列映射后预览校验结果</div>" +
      '<div class="table-wrap"><table class="table small"><thead><tr>' + selects + "</tr><tr>" +
      parsed.header.map(function(h){ return "<th>" + esc(h) + "</th>"; }).join("") + "</tr></thead>" +
      '<tbody id="previewBody"></tbody></table></div>' +
      '<div id="importSummary" class="import-summary"></div>' +
      '<div class="row-actions"><button class="btn primary" data-act="confirmImport">确认导入</button>' +
      '<span class="muted">追加模式将保留当前名单并跳过重复学号</span></div>';
  }
  function renderPreview(){
    if(!state.parsed) return;
    if(!window.CFRosterValidator){ toast("校验模块未加载", "error"); return; }
    var mode = (byId("importMode") && byId("importMode").value) || "replace";
    var existing = {};
    if(mode === "append"){
      (state.roster.学生 || []).forEach(function(s){ if(s.学号) existing[String(s.学号)] = true; });
    }
    var res = window.CFRosterValidator.validate(state.parsed.rows, state.mapping, existing);
    state.lastValidation = res;
    var body = byId("previewBody");
    if(!body) return;
    var skipByLine = {};
    res.skipped.forEach(function(s){ skipByLine[s.line] = s.reason; });
    body.innerHTML = state.parsed.rows.slice(0, 15).map(function(row, idx){
      var line = idx + 1;
      var reason = skipByLine[line];
      var cls = reason ? "tr-skip" : "";
      return '<tr class="' + cls + '">' + row.map(function(c){ return "<td>" + esc(c) + "</td>"; }).join("") +
        (reason ? '<td class="reason" colspan="' + Math.max(1, row.length) + '">✕ ' + esc(reason) + "</td>" : "") + "</tr>";
    }).join("");
    var sum = res.summary;
    byId("importSummary").innerHTML =
      '<span class="sum-ok">成功 ' + sum.success + " 行</span>" +
      '<span class="sum-skip">跳过 ' + sum.skipped + " 行</span>" +
      '<span class="muted">共 ' + sum.total + " 行</span>";
  }
  function confirmImport(){
    var res = state.lastValidation;
    if(!res){ toast("请先解析预览", "error"); return; }
    if(!res.accepted.length){ toast("没有可导入的有效行", "error"); return; }
    var mode = (byId("importMode") && byId("importMode").value) || "replace";
    var list = mode === "append" ? (state.roster.学生 || []).slice() : [];
    res.accepted.forEach(function(a){
      list.push({序号:list.length + 1, 学号:a.sid, 姓名:a.name, 专业:a.major, 状态:a.status, 备注:a.remark});
    });
    list.forEach(function(s, i){ s.序号 = i + 1; });
    state.roster.学生 = list;
    state.roster.更新时间 = new Date().toLocaleString("zh-CN");
    saveRoster();
    closeImport();
    showSection("roster");
    toast("导入完成：成功 " + res.summary.success + " 行，跳过 " + res.summary.skipped + " 行");
  }

  /* ---------------- 分区：弹幕互动（A2） ---------------- */
  function dmRowHtml(r, id, canHide){
    var mine = r.nickname === id.nickname;
    var hidden = r.visible === false;
    var roleTag = r.role === "teacher" ? '<span class="dm-role">教师</span>' : "";
    var action = "";
    if(canHide){
      // 隐藏后教师端不删除该条，保留「已隐藏 + 恢复显示」以防误触；学生端则不渲染
      action = hidden
        ? '<span class="dm-hidden-tag">已隐藏</span><button class="mini mini-restore" data-restore="' + r.id + '" aria-label="恢复显示">恢复显示</button>'
        : '<button class="mini" data-hide="' + r.id + '" aria-label="隐藏弹幕">隐藏</button>';
    }
    return '<div class="dm-row' + (mine ? " dm-mine" : "") + (hidden ? " dm-hidden" : "") + '"><span class="dm-nick">' + roleTag + esc(r.nickname) + "</span>" +
      '<span class="dm-text">' + esc(r.content) + "</span>" + action + "</div>";
  }
  function dmWallHtml(){
    var id = ident() || {nickname:""};
    var teacher = isTeacher();
    var list = state.dmList.filter(function(r){ return teacher || r.visible !== false; });
    return list.length ? list.slice().reverse().map(function(r){ return dmRowHtml(r, id, teacher); }).join("")
      : '<div class="empty">暂无弹幕，发送第一条吧</div>';
  }
  function dmHiddenBarHtml(){
    if(!isTeacher()) return "";
    var n = state.dmList.filter(function(r){ return r.visible === false; }).length;
    if(!n) return "";
    return '<div class="dm-hidden-bar">已隐藏 ' + n + ' 条（仅教师端可见，学生端已隐藏；误触可恢复）' +
      '<button class="mini mini-restore" data-act="restoreAllDm">全部恢复</button></div>';
  }
  function simBarHtml(){
    if(!isTeacher()) return "";
    return '<div class="sim-bar" id="simBar">' +
      '<b>现场演示 · 模拟学生弹幕</b>' +
      '<span>真实课堂中学生以「学生」身份进入自行发言；单人演示可用下方按钮模拟同学自动发弹幕。</span>' +
      '<button class="btn ghost small" data-act="toggleSim">' + (state.simOn ? "停止自动模拟" : "开启自动模拟") + "</button>" +
      '<button class="btn ghost small" data-act="simOne">立即模拟一条</button>' +
      '<span id="simStatus">' + (state.simOn ? "● 自动发送中（约 3 秒/条，已模拟 " + state.simCount + " 条）" : "未开启") + "</span>" +
      "</div>";
  }
  function renderSimBar(){
    var bar = byId("simBar"); if(bar) bar.outerHTML = simBarHtml();
  }
  function renderDanmaku(isStudent){
    byId("mainPanel").innerHTML =
      '<div class="page-head"><div><h2>弹幕互动</h2><p class="sub">约 2 秒轮询同步，按已见最大 id 去重；窗口切回时补拉，连续失败自动降级停空转。</p></div>' +
        '<span class="badge ' + (state.netDegraded ? "badge-warn" : "badge-ok") + '">' +
        (state.netDegraded ? "同步已降级" : "同步正常") + "</span></div>" +
      '<div class="card"><div class="dm-wall" id="dmWall">' + dmWallHtml() + "</div>" +
        '<div id="dmHiddenSlot">' + dmHiddenBarHtml() + "</div>" +
        '<div class="composer"><input id="dmInput" maxlength="200" placeholder="输入弹幕，回车发送（文明发言）" aria-label="弹幕内容">' +
        '<button class="btn primary" data-act="sendDm">发送</button></div>' +
        simBarHtml() + "</div>";
  }
  function refreshDanmakuWall(){
    var wall = byId("dmWall");
    if(wall) wall.innerHTML = dmWallHtml();
    var slot = byId("dmHiddenSlot");
    if(slot) slot.innerHTML = dmHiddenBarHtml();
  }
  function sendDm(){
    var input = byId("dmInput");
    var text = trim(input.value);
    if(!text){ toast("弹幕不能为空", "error"); return; }
    cloud.sendDanmaku(text).then(function(){
      input.value = "";
      toast("已发送");
    }).catch(function(e){ toast(e.message, "error"); });
  }
  /* 教师端一键撤销全部隐藏，防止批量误触 */
  function restoreAllDm(){
    if(!isTeacher()) return;
    var hidden = state.dmList.filter(function(r){ return r.visible === false; });
    if(!hidden.length) return;
    Promise.all(hidden.map(function(r){ return cloud.restoreDanmaku(r.id); })).then(function(){
      hidden.forEach(function(r){ r.visible = true; });
      refreshDanmakuWall();
      toast("已恢复全部 " + hidden.length + " 条弹幕");
    }).catch(function(e){ toast(e.message, "error"); });
  }

  /* ---------- 自动模拟学生弹幕（单人现场演示用） ---------- */
  var SIM_TEXTS = [
    "老师好，能听清吗？", "这个知识点讲得很清楚", "例题能不能再讲一遍",
    "打卡到位～", "有随堂测验吗？", "大写明白了", "刚才那页 PPT 能回看一下吗",
    "这个和上次作业有关联吗", "老师辛苦了", "我懂了！",
    "这里有个疑问，是必须加索引吗？", "笔记记好了", "同意楼上", "求一份课前资料"
  ];
  function simStudentName(){
    var students = (state.roster.学生 || []).filter(function(s){ return trim(s.姓名); });
    if(students.length){
      // 尽量避开当前教师昵称，使用名单里的真实学生姓名
      var pool = students.filter(function(s){ return s.姓名 !== (ident() || {}).nickname; });
      var arr = pool.length ? pool : students;
      return arr[Math.floor(Math.random() * arr.length)].姓名;
    }
    return "同学" + String.fromCharCode(65 + (state.simCount % 26));
  }
  function simOne(){
    if(!isTeacher()) return Promise.resolve();
    var name = simStudentName();
    var text = SIM_TEXTS[Math.floor(Math.random() * SIM_TEXTS.length)];
    return cloud.sendDanmaku(text, name).then(function(){
      state.simCount++;
      renderSimBar();
    }).catch(function(){});
  }
  function stopSim(){
    if(state.simTimer){ clearInterval(state.simTimer); state.simTimer = null; }
    state.simOn = false;
    renderSimBar();
  }
  function toggleSim(){
    if(state.simOn){ stopSim(); toast("已停止自动模拟学生弹幕"); return; }
    state.simOn = true;
    renderSimBar();
    simOne();                                   // 立即来一条，演示不用等
    state.simTimer = setInterval(simOne, 3000); // 之后每 3 秒一条
    toast("已开启自动模拟：每 3 秒模拟一位同学发弹幕");
  }

  /* ---------------- 分区：随堂测验（教师发题 / 学生答题） ---------------- */
  function questionsHtml(){
    return state.qList.slice().reverse().map(function(q){
      var opts = safeParseOptions(q.options);
      var answer = opts[q.answer_index] || "—";
      return '<div class="q-item"><div class="q-stem">Q' + q.id + " · " + esc(q.stem) + "</div>" +
        '<div class="q-opts">' + opts.map(function(o, i){
          return '<span class="q-opt' + (i === q.answer_index ? " q-correct" : "") + '">' +
            "ABCD"[i] + ". " + esc(o) + "</span>";
        }).join("") + "</div>" +
        '<div class="q-meta">正确答案：<b>' + esc(answer) + "</b> · " + esc(q.created_at ? q.created_at.slice(11,19) : "") +
          ' · <span class="timer-tag' + (qExpired(q) ? " expired" : "") + '">' + esc(qLimitText(q)) + "</span></div>" +
        '<div class="q-actions"><button class="btn ghost small" data-stats="' + q.id + '">查看统计</button>' +
        '<button class="btn ghost small" data-withdraw="' + q.id + '">撤回</button></div></div>';
    }).join("");
  }
  function renderQuiz(){
    byId("mainPanel").innerHTML =
      '<div class="page-head"><div><h2>随堂测验 · 教师发题</h2><p class="sub">发布单选随堂题，学生端实时收到并作答，统计支持正确率与 CSV 导出。</p></div></div>' +
      '<div class="card form-card"><h3>发布新题</h3>' +
        '<label>题干<textarea id="qStem" rows="2" maxlength="500" placeholder="例如：需求分析阶段的核心产出是？"></textarea></label>' +
        '<div class="opt-grid">' + [0,1,2,3].map(function(i){
          return '<label>选项 ' + "ABCD"[i] + '<input class="qOpt" data-opt="' + i + '" maxlength="120" placeholder="选项内容"></label>';
        }).join("") + "</div>" +
        '<div class="row-fields"><label>正确答案<select id="qAnswer"><option value="0">A</option><option value="1">B</option>' +
        '<option value="2">C</option><option value="3">D</option></select></label>' +
        '<label>解析（可选）<input id="qExplain" maxlength="500" placeholder="答题后展示"></label></div>' +
        '<div class="row-fields"><label>答题时限<select id="qDuration">' +
          '<option value="0">不限时</option><option value="30">30 秒</option>' +
          '<option value="60" selected>60 秒</option><option value="120">120 秒</option>' +
          '<option value="180">180 秒</option><option value="300">300 秒</option></select></label>' +
        '<label>自定义秒数（可选，填则覆盖上方）<input id="qDurationCustom" type="number" min="1" max="3600" placeholder="如 45"></label></div>' +
        '<div class="row-actions"><button class="btn primary" data-act="publishQ">发布题目</button></div></div>' +
      '<div class="card"><div class="card-bar"><b>已发布题目</b><span class="muted">' + state.qList.length + " 题</span></div>" +
        '<div id="teacherQList">' + (state.qList.length ? questionsHtml() : '<div class="empty">尚未发布题目</div>') + "</div></div>";
  }
  function publishQuestion(){
    var stem = trim(byId("qStem").value);
    if(!stem){ toast("题干不能为空", "error"); return; }
    var opts = [];
    var els = byId("mainPanel").querySelectorAll(".qOpt");
    for(var i = 0; i < els.length; i++){ var v = trim(els[i].value); if(v) opts.push(v); }
    if(opts.length < 2){ toast("至少填写两个选项", "error"); return; }
    var ans = parseInt(byId("qAnswer").value, 10);
    if(ans >= opts.length){ toast("正确答案超出选项范围", "error"); return; }
    var custom = parseInt(byId("qDurationCustom").value, 10);
    var duration = (isFinite(custom) && custom > 0) ? custom : parseInt(byId("qDuration").value, 10) || 0;
    if(duration > 3600){ toast("时限最长 3600 秒", "error"); return; }
    cloud.publishQuestion({stem:stem, options:opts, answer_index:ans,
      explanation:trim(byId("qExplain").value), duration_sec:duration})
      .then(function(){ toast("题目已发布" + (duration > 0 ? "（限时 " + duration + " 秒）" : "（不限时）")); })
      .catch(function(e){ toast(e.message, "error"); });
  }

  function safeParseOptions(raw){
    if(Array.isArray(raw)) return raw;
    try { var a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch(e){ return []; }
  }
  function renderStudentQuiz(){
    var q = null;
    for(var i = state.qList.length - 1; i >= 0; i--){ if(state.qList[i].published !== false){ q = state.qList[i]; break; } }
    if(!q){
      byId("mainPanel").innerHTML = '<div class="card"><div class="empty big">老师还没有发布题目，稍等一下～</div></div>';
      return;
    }
    var opts = safeParseOptions(q.options);
    var answered = !!state.answered[q.id];
    var expired = qExpired(q);
    var blocked = answered || expired;
    var btns = opts.map(function(o, i){
      return '<button class="answer-btn' + (blocked ? " disabled" : "") + '" data-answer="' + i + '" data-qid="' + q.id + '">' +
        '<b>' + "ABCD"[i] + "</b><span>" + esc(o) + "</span></button>";
    }).join("");
    var timerHtml = q.deadline
      ? '<span class="timer-tag' + (expired ? " expired" : "") + '" id="quizTimer">' + esc(qLimitText(q)) + "</span>"
      : '<span class="timer-tag" id="quizTimer">不限时</span>';
    byId("mainPanel").innerHTML =
      '<div class="page-head"><div><h2>随堂答题</h2><p class="sub">同一题目每人仅计一次有效作答，重复提交会被识别；限时题倒计时结束自动截止。</p></div>' +
        '<span class="badge badge-ok">题目 #' + q.id + "</span></div>" +
      '<div class="card quiz-card"><h3>' + esc(q.stem) + "</h3>" +
        '<div class="quiz-timer-line">' + timerHtml + "</div>" +
        '<div class="answer-list">' + btns + "</div>" +
        (answered ? '<p class="answered-hint">✓ 你已作答，等待老师统计</p>'
          : '<p class="answered-hint expired-hint" id="quizExpiredHint"' + (expired ? "" : " hidden") + '>本题已截止，无法作答</p>') + "</div>";
    startQuizTicker();
  }
  function submitAnswer(qid, choice){
    if(state.answered[qid]){ toast("你已作答，不能重复提交", "error"); return; }
    var q = state.questions[qid] || state.qList.filter(function(x){ return x.id === qid; })[0];
    if(qExpired(q)){ toast("本题已超时，无法提交", "error"); renderStudentQuiz(); return; }
    cloud.fetchAnswers(qid).then(function(rows){
      var dup = rows.some(function(r){ return r.display_name === ident().nickname; });
      if(dup){ state.answered[qid] = true; toast("检测到重复作答，本次不计入", "error"); renderStudentQuiz(); return; }
      return cloud.submitAnswer(qid, choice).then(function(){
        state.answered[qid] = true;
        toast("作答已提交");
        renderStudentQuiz();
      });
    }).catch(function(e){ toast(e.message, "error"); });
  }

  /* ---------- 答题倒计时：每秒局部刷新，不整页重渲染 ---------- */
  function currentPublishedQuestion(){
    for(var i = state.qList.length - 1; i >= 0; i--){
      if(state.qList[i].published !== false) return state.qList[i];
    }
    return null;
  }
  function tickQuiz(){
    if(state.section === "squiz"){
      var q = currentPublishedQuestion();
      if(!q || !q.deadline) return;
      var el = byId("quizTimer");
      var left = qRemaining(q);
      if(el){
        el.textContent = qLimitText(q);
        if(left <= 0) el.className = "timer-tag expired";
      }
      if(left <= 0 && !state.answered[q.id] && !state.expiredNotified[q.id]){
        // 刚到截止时刻：局部禁用选项并给出提示（只触发一次，不整页重渲染）
        state.expiredNotified[q.id] = true;
        var btns = byId("mainPanel").querySelectorAll(".answer-btn");
        for(var j = 0; j < btns.length; j++) btns[j].classList.add("disabled");
        var hint = byId("quizExpiredHint"); if(hint) hint.hidden = false;
      }
    } else if(state.section === "quiz"){
      var box = byId("teacherQList");
      if(box && state.qList.length) box.innerHTML = questionsHtml();
    }
  }
  function startQuizTicker(){
    stopQuizTicker();
    if(state.section !== "quiz" && state.section !== "squiz") return;
    state.quizTimer = setInterval(tickQuiz, 1000);
  }
  function stopQuizTicker(){
    if(state.quizTimer){ clearInterval(state.quizTimer); state.quizTimer = null; }
  }

  /* ---------------- 分区：答题统计（A4） ---------------- */
  function renderStatsHub(){
    if(!state.qList.length){
      byId("mainPanel").innerHTML = '<div class="card"><div class="empty big">发布题目后即可查看统计</div></div>';
      return;
    }
    var list = state.qList.slice().reverse().map(function(q){
      return '<div class="stat-entry"><div><b>Q' + q.id + "</b> " + esc(q.stem) + "</div>" +
        '<button class="btn ghost small" data-stats="' + q.id + '">查看统计</button></div>';
    }).join("");
    byId("mainPanel").innerHTML =
      '<div class="page-head"><div><h2>答题统计</h2><p class="sub">各选项人数与占比、正确率、空状态与 CSV 导出。</p></div></div>' +
      '<div class="card">' + list + "</div>";
  }
  function showStats(qid){
    state.statsQid = qid;
    var q = state.questions[qid] || state.qList.filter(function(x){ return x.id === qid; })[0];
    cloud.fetchAnswers(qid).then(function(rows){
      var question = {
        options: q ? safeParseOptions(q.options) : [],
        answer_index: q ? q.answer_index : -1
      };
      var s = window.CFStats.summarizeAnswers(rows, question);
      var bars = s.byOption.map(function(o){
        return '<div class="bar-row"><div class="bar-label">' + o.letter + ". " + esc(o.label || "（空）") +
          (o.correct ? ' <span class="tag-ok">正确</span>' : "") + "</div>" +
          '<div class="bar-track"><div class="bar-fill' + (o.correct ? " bar-correct" : "") + '" style="width:' + o.percent + '%"></div></div>' +
          '<span class="bar-num">' + o.count + " 人 · " + o.percent + "%</span></div>";
      }).join("");
      var body = s.empty
        ? '<div class="empty big">本题暂无作答，统计将在学生提交后显示</div>'
        : '<div class="stat-top"><span>有效作答 <b>' + s.validTotal + "</b></span>" +
          '<span>正确率 <b class="acc">' + s.accuracy + "%</b></span>" +
          '<span>正确人数 <b>' + s.correctCount + "</b></span></div>" +
          '<div class="bars">' + bars + "</div>";
      var answers = rows.slice().reverse().map(function(r){
        return '<div class="dm-row"><span class="dm-nick">' + esc(r.display_name) + "</span>" +
          '<span class="dm-text">' + ("ABCD"[r.choice] || r.choice) + "</span></div>";
      }).join("");
      byId("mainPanel").innerHTML =
        '<div class="page-head"><div><h2>统计 · Q' + qid + "</h2><p class=\"sub\">" + esc(q ? q.stem : "") + "</p></div>" +
        '<button class="btn ghost" data-act="statsBack">返回列表</button></div>' +
        '<div class="card">' + body + "</div>" +
        '<div class="card"><div class="card-bar"><b>作答明细</b>' +
        '<button class="btn ghost small" data-act="exportCsv">导出 CSV</button></div><div class="dm-wall">' +
        (answers || '<div class="empty">暂无明细</div>') + "</div></div>";
      state.lastStats = {qid:qid, summary:s};
    }).catch(function(e){ toast(e.message, "error"); });
  }
  function exportStatsCsv(){
    if(!state.lastStats){ toast("暂无统计可导出", "error"); return; }
    var csv = window.CFStats.toCsv(state.lastStats.qid, state.lastStats.summary);
    download("统计-Q" + state.lastStats.qid + ".csv", csv, "text/csv;charset=utf-8");
  }

  /* ---------------- 分区：数据入仓（A5 方向1） ---------------- */
  function renderArchive(){
    var snap = cloud.snapshot();
    var ctx = {room: ident().room, roster: state.roster, danmaku: snap.danmaku,
      questions: snap.questions, answers: snap.answers};
    var batch = window.CFArchive.buildCommitBatch(ctx);
    state.pendingArchive = batch;
    var tree = batch.files.map(function(f){
      return '<div class="tree-row"><span class="tree-path">' + esc(f.path) + "</span>" +
        '<span class="tree-bytes">' + f.content.length + " B</span></div>";
    }).join("");
    byId("mainPanel").innerHTML =
      '<div class="page-head"><div><h2>过程化数据入仓</h2><p class="sub">名单（学号脱敏）、弹幕、题目、答卷以可阅读、可版本化的文本纳入仓库。</p></div>' +
        '<button class="btn primary" data-act="downloadArchive">下载入仓批次</button></div>' +
      '<div class="card"><div class="card-bar"><b>待提交文件</b><span class="muted">' + batch.files.length + " 个 · 课堂 " + esc(batch.room) + "</span></div>" +
        '<div class="tree">' + tree + "</div></div>" +
      '<div class="card tip"><b>隐私与提交</b><p>名单学号默认脱敏（保留前4后2）；弹幕与答卷仅含昵称。文件名含时间戳 ' + esc(batch.stamp) +
        '，可用自动化脚本按 manifest 逐文件提交到仓库，形成可追溯的过程记录。</p></div>';
  }
  function downloadArchive(){
    if(!state.pendingArchive){ toast("暂无批次", "error"); return; }
    download("入仓批次-" + state.pendingArchive.stamp + ".json",
      JSON.stringify(state.pendingArchive, null, 2));
  }

  /* ---------------- 分区：公平点名（A5 方向2） ---------------- */
  function renderRollcall(){
    var picked = state.rollResult ? state.rollResult.picked.map(function(p){
      return '<div class="dm-row"><span class="dm-nick">' + esc(p.name) + "</span>" +
        '<span class="muted">' + esc(p.sid) + "</span></div>";
    }).join("") : '<div class="empty">设置种子与人数，点击「开始点名」</div>';
    byId("mainPanel").innerHTML =
      '<div class="page-head"><div><h2>公平点名 · 可复现</h2><p class="sub">同一课堂号 + 同一日期 + 同一名单 → 同一结果，过程可审计。</p></div></div>' +
      '<div class="card form-card"><div class="row-fields">' +
        '<label>种子文本<input id="seedText" value="' + esc(ident().room + "-" + new Date().toISOString().slice(0,10)) + '"></label>' +
        '<label>抽取人数<input id="rollCount" type="number" min="1" max="50" value="3"></label></div>' +
        '<div class="row-actions"><button class="btn primary" data-act="doRoll">开始点名</button>' +
        (state.rollResult ? '<button class="btn ghost" data-act="exportRoll">导出点名记录</button>' : "") + "</div></div>" +
      '<div class="card"><div class="card-bar"><b>点名结果</b>' +
        (state.rollResult ? '<span class="muted">种子哈希 ' + state.rollResult.seedHash + "</span>" : "") + "</div>" +
        '<div class="dm-wall">' + picked + "</div></div>";
  }
  function doRoll(){
    if(!window.CFStats){ toast("统计模块未加载", "error"); return; }
    var students = (state.roster.学生 || []).map(function(s){
      return {sid:s.学号, name:s.姓名, 学号:s.学号, 姓名:s.姓名};
    });
    if(!students.length){ toast("请先导入名单", "error"); return; }
    var seed = trim(byId("seedText").value) || "DEFAULT";
    var count = parseInt(byId("rollCount").value, 10) || 1;
    state.rollResult = window.CFStats.reproducibleRollCall(students, seed, count);
    renderRollcall();
  }
  function exportRoll(){
    if(!state.rollResult){ toast("请先点名", "error"); return; }
    download("点名记录.json", JSON.stringify(state.rollResult, null, 2));
  }

  /* ---------------- 分区：安全边界（A3） ---------------- */
  function renderSecurity(){
    byId("mainPanel").innerHTML =
      '<div class="page-head"><div><h2>教师身份与安全边界</h2><p class="sub">说明本系统采用的方式、能防什么、不能防什么。</p></div></div>' +
      '<div class="card"><h3>已实施的改进</h3><ul class="bullets">' +
      '<li>移除前端明文口令比对，改用 <b>SHA-256 摘要校验</b>（lib/sha256.js），源码与控制台均不出现明文口令。</li>' +
      '<li>教师校验通过后签发 <b>一次性课堂码</b>（仅存于当前会话 sessionStorage）。</li>' +
      '<li>凭据以摘要形式内置，比对采用等长常量时间风格，降低时序侧信道风险。</li>' +
      '<li>考试期间云端操作走本地 mock，<b>不写线上生产数据</b>（题目 1.2-3）。</li></ul></div>' +
      '<div class="card warn-card"><h3>残余风险（诚实声明）</h3><p>前端摘要校验只能防止「看源码就拿到明文口令」，<b>不是服务端鉴权</b>：摘要随静态资源分发，可被重放。' +
      '真正的强鉴权需服务端 challenge-response 或登录令牌。本改进定位为「消除明文泄露 + 明确安全边界」，不夸大为安全认证。</p></div>' +
      '<div class="card"><div class="card-bar"><b>当前会话一次性课堂码</b></div>' +
      '<div class="code-box">' + esc(cloud.getOneTimeCode() || "—") + "</div></div>";
  }

  /* ---------------- 分区：学生答题统计（已答 / 未答） ---------------- */
  function publishedQuestions(){
    return state.qList.filter(function(q){ return q.published !== false; });
  }
  /** 按昵称从云端答卷中找出本人的作答，并回填本机 answered（刷新后仍防重复） */
  function fetchMyAnswers(){
    var qs = publishedQuestions();
    var me = ident() ? ident().nickname : "";
    return Promise.all(qs.map(function(q){ return cloud.fetchAnswers(q.id); }))
      .then(function(groups){
        var map = {};
        groups.forEach(function(rows, i){
          var hit = rows.filter(function(r){ return r.display_name === me; })[0];
          if(hit){ map[qs[i].id] = hit; state.answered[qs[i].id] = true; }
        });
        return map;
      });
  }
  function renderStudentStats(){
    var qs = publishedQuestions().slice().reverse();
    if(!qs.length){
      byId("mainPanel").innerHTML = '<div class="card"><div class="empty big">老师还没有发布题目，稍等一下～</div></div>';
      return;
    }
    var ver = ++state.studentStatsVer;
    fetchMyAnswers().then(function(my){
      if(ver !== state.studentStatsVer || state.section !== "sstats") return;
      var done = [], todo = [], correct = 0;
      var latestId = qs[0] ? qs[0].id : 0;   // 学生端仅可作答最新发布的题目
      qs.forEach(function(q){
        var hit = my[q.id];
        if(hit){
          var isRight = hit.choice === q.answer_index;
          if(isRight) correct++;
          done.push('<div class="stat-entry"><div><b>Q' + q.id + "</b> " + esc(q.stem) +
            '<div class="q-meta">你的答案：<b>' + ("ABCD"[hit.choice] || hit.choice) + "</b>" +
            " · 正确答案：<b>" + ("ABCD"[q.answer_index] || q.answer_index) + "</b>" +
            " · " + esc(hit.created_at ? hit.created_at.slice(11, 19) : "") + "</div></div>" +
            '<span class="badge ' + (isRight ? "badge-ok" : "badge-warn") + '">' + (isRight ? "✓ 正确" : "✗ 错误") + "</span></div>");
        } else {
          var expired = qExpired(q);
          todo.push('<div class="stat-entry"><div><b>Q' + q.id + "</b> " + esc(q.stem) +
            '<div class="q-meta">' + (expired ? "限时题已截止，未作答" : (q.deadline ? "限时题 · " + esc(qLimitText(q)) : "不限时 · 仍可作答")) + "</div></div>" +
            (expired ? '<span class="badge badge-warn">未答 · 已截止</span>'
              : (q.id === latestId ? '<button class="btn primary small" data-act="goQuiz">去作答</button>'
                 : '<span class="badge badge-warn">未作答</span>')) + "</div>");
        }
      });
      var total = qs.length, d = done.length, u = todo.length;
      var chips = '<span class="chipstat">已答 <b>' + d + "</b></span>" +
                  '<span class="chipstat">未答 <b>' + u + "</b></span>" +
                  '<span class="chipstat">总题数 <b>' + total + "</b></span>" +
                  '<span class="chipstat">答对 <b>' + correct + "</b></span>" +
                  '<span class="chipstat">个人正确率 <b>' + (d ? Math.round(correct * 100 / d) : 0) + "%</b></span>";
      byId("mainPanel").innerHTML =
        '<div class="page-head"><div><h2>答题统计</h2><p class="sub">以云端答卷记录为准，区分已答题与未答题；刷新页面后记录不丢失。</p></div>' +
          '<button class="btn ghost" data-act="refreshStudentStats">刷新统计</button></div>' +
        '<div class="chips">' + chips + "</div>" +
        '<div class="card"><div class="card-bar"><b>已答题</b><span class="muted">' + d + " 题</span></div>" +
          (done.join("") || '<div class="empty">暂无已答题记录</div>') + "</div>" +
        '<div class="card"><div class="card-bar"><b>未答题</b><span class="muted">' + u + " 题</span></div>" +
          (todo.join("") || '<div class="empty">全部题目都已作答，很棒</div>') + "</div>";
    }).catch(function(e){ toast(e.message, "error"); });
  }

  /* ---------------- 分区：学生状态 ---------------- */
  function renderStudentStatus(){
    var id = ident();
    var total = publishedQuestions().length;
    var ver = ++state.studentStatsVer;
    fetchMyAnswers().then(function(my){
      if(ver !== state.studentStatsVer || state.section !== "sstatus") return;
      var doneCount = Object.keys(my).length;
      byId("mainPanel").innerHTML =
        '<div class="page-head"><div><h2>我的课堂状态</h2><p class="sub">当前身份、已答/未答题数与同步状态。</p></div></div>' +
        '<div class="card"><div class="kv"><span>昵称</span><b>' + esc(id.nickname) + "</b></div>" +
          '<div class="kv"><span>课堂号</span><b>' + esc(id.room) + "</b></div>" +
          '<div class="kv"><span>角色</span><b>学生</b></div>' +
          '<div class="kv"><span>已答 / 未答</span><b>' + doneCount + " / " + Math.max(0, total - doneCount) + "</b></div>" +
          '<div class="kv"><span>弹幕条数</span><b>' + state.dmList.filter(function(r){ return r.visible !== false; }).length + "</b></div>" +
          '<div class="kv"><span>同步状态</span><b class="' + (state.netDegraded ? "warn-text" : "ok-text") + '">' +
          (state.netDegraded ? "已降级" : "正常") + "</b></div></div>";
    }).catch(function(e){ toast(e.message, "error"); });
  }

  /* ---------------- 实时同步（poll + 去重 + 降级） ---------------- */
  function startSync(){
    stopSync();
    state.lastDm = 0; state.lastQ = 0; state.dmSyncTicks = 0;
    state.seenDm = Object.create(null); state.seenQ = Object.create(null);
    state.dmList = []; state.qList = [];
    state.pollStops.push(cloud.poll(function(){
      return cloud.fetchDanmaku(state.lastDm).then(function(rows){
        rows.forEach(function(r){
          state.lastDm = Math.max(state.lastDm, r.id);
          if(state.seenDm[r.id]) return;      // 去重
          state.seenDm[r.id] = true;
          // 教师端保留隐藏项以便撤销恢复；学生端渲染时过滤 hidden
          state.dmList.push(r);
        });
        if(state.section === "danmaku" || state.section === "sdanmaku") refreshDanmakuWall();
        // 每 3 轮做一次全量可见性校准：让已打开的学生端/教师端同步「隐藏」操作
        if(state.dmSyncTicks++ % 3 === 0){
          cloud.fetchDanmaku(0).then(function(all){
            var vis = Object.create(null);
            all.forEach(function(r){ vis[r.id] = r.visible !== false; });
            var changed = false;
            state.dmList.forEach(function(r){
              if(Object.prototype.hasOwnProperty.call(vis, r.id) && (r.visible !== false) !== vis[r.id]){
                r.visible = vis[r.id];
                changed = true;
              }
            });
            if(changed && (state.section === "danmaku" || state.section === "sdanmaku")) refreshDanmakuWall();
          }).catch(function(){});
        }
      });
    }, 1800, {onDegrade: function(){ state.netDegraded = true; toast("连续同步失败，已降级停空转", "error"); },
              onSuccess: function(){ state.netDegraded = false; }}));

    state.pollStops.push(cloud.poll(function(){
      return cloud.fetchQuestions(state.lastQ).then(function(rows){
        rows.forEach(function(r){
          state.lastQ = Math.max(state.lastQ, r.id);
          if(state.seenQ[r.id]) return;
          state.seenQ[r.id] = true;
          state.questions[r.id] = r;
          state.qList.push(r);
        });
        if(!rows.length) return;   // 无新题时不重渲染，避免打断作答/填表
        if(state.section === "quiz") byId("teacherQList") && (byId("teacherQList").innerHTML = state.qList.length ? questionsHtml() : '<div class="empty">尚未发布题目</div>');
        if(state.section === "squiz" || state.section === "stats" ||
           state.section === "sstats" || state.section === "sstatus") showSection(state.section);
      });
    }, 1800, {onDegrade: function(){ state.netDegraded = true; },
              onSuccess: function(){ if(state.netDegraded){ state.netDegraded = false; } }}));
  }
  function stopSync(){
    stopQuizTicker();
    state.pollStops.forEach(function(s){ try{ s(); }catch(e){} });
    state.pollStops = [];
  }

  /* ---------------- 事件绑定（委托） ---------------- */
  function bindEvents(){
    byId("inRole").addEventListener("change", function(){
      var isT = this.value === "teacher";
      var nameEl = byId("inName");
      // 仅当昵称仍为默认占位时随角色切换，避免覆盖用户自填昵称
      if(nameEl.value === "同学A" || nameEl.value === "授课教师" || !nameEl.value){
        nameEl.value = isT ? "授课教师" : "同学A";
      }
      refreshEnterHints();
    });
    byId("enterBtn").addEventListener("click", doEnter);
    byId("exitBtn").addEventListener("click", doExit);
    byId("sideNav").addEventListener("click", function(e){
      var b = e.target.closest(".nav-item");
      if(b) showSection(b.getAttribute("data-section"));
    });
    byId("parseBtn").addEventListener("click", doParsePreview);
    byId("previewBox").addEventListener("change", function(e){
      if(e.target.getAttribute("data-col") !== null && e.target.tagName === "SELECT"){
        var col = parseInt(e.target.getAttribute("data-col"), 10);
        var key = e.target.value;
        Object.keys(state.mapping).forEach(function(k){ if(state.mapping[k] === col) delete state.mapping[k]; });
        if(key) state.mapping[key] = col;
        renderPreview();
      }
    });
    byId("cancelImport").addEventListener("click", closeImport);
    byId("importModal").addEventListener("click", function(e){ if(e.target === this) closeImport(); });
    byId("importMode").addEventListener("change", function(){ if(state.parsed) renderPreview(); });

    byId("cancelSetCode").addEventListener("click", closeSetCode);
    byId("setCodeModal").addEventListener("click", function(e){ if(e.target === this) closeSetCode(); });
    byId("saveCodeBtn").addEventListener("click", saveCode);
    refreshCodeStatus();

    document.addEventListener("click", function(e){
      var t = e.target;
      var act = t.getAttribute("data-act");
      if(act === "openSetCode") openSetCode();
      else if(act === "resetCode") resetCode();
      else if(act === "goQuiz") showSection("squiz");
      else if(act === "refreshStudentStats") showSection("sstats");
      else if(act === "openImport") openImport();
      else if(act === "confirmImport") confirmImport();
      else if(act === "sendDm") sendDm();
      else if(act === "restoreAllDm") restoreAllDm();
      else if(act === "toggleSim") toggleSim();
      else if(act === "simOne") simOne();
      else if(act === "publishQ") publishQuestion();
      else if(act === "statsBack") showSection("stats");
      else if(act === "exportCsv") exportStatsCsv();
      else if(act === "downloadArchive") downloadArchive();
      else if(act === "doRoll") doRoll();
      else if(act === "exportRoll") exportRoll();

      var stats = t.getAttribute("data-stats");
      if(stats) showStats(parseInt(stats, 10));
      var hide = t.getAttribute("data-hide");
      if(hide){
        var hid = parseInt(hide, 10);
        cloud.hideDanmaku(hid).then(function(){
          // 云端已落盘隐藏，还需同步内存列表，否则重绘仍会显示该条
          state.dmList.forEach(function(r){ if(String(r.id) === String(hid)) r.visible = false; });
          refreshDanmakuWall();
          toast("已隐藏，学生端不可见；误触可点「恢复显示」");
        }).catch(function(err){ toast(err.message, "error"); });
      }
      var restore = t.getAttribute("data-restore");
      if(restore){
        var rid = parseInt(restore, 10);
        cloud.restoreDanmaku(rid).then(function(){
          state.dmList.forEach(function(r){ if(String(r.id) === String(rid)) r.visible = true; });
          refreshDanmakuWall();
          toast("已恢复显示，学生端重新可见");
        }).catch(function(err){ toast(err.message, "error"); });
      }
      var withdraw = t.getAttribute("data-withdraw");
      if(withdraw){
        cloud.withdrawQuestion(parseInt(withdraw, 10)).then(function(){
          state.qList = state.qList.filter(function(q){ return String(q.id) !== String(withdraw); });
          showSection("quiz");
        }).catch(function(err){ toast(err.message, "error"); });
      }
      var answer = t.getAttribute("data-answer");
      if(answer !== null && answer !== undefined && t.classList.contains("answer-btn")){
        submitAnswer(parseInt(t.getAttribute("data-qid"), 10), parseInt(answer, 10));
      }
    });
    document.addEventListener("keydown", function(e){
      if(e.key === "Enter" && byId("dmInput") && document.activeElement === byId("dmInput")){
        e.preventDefault(); sendDm();
      }
    });
    document.addEventListener("change", function(e){
      var sel = e.target.closest(".sel-status");
      if(sel){
        var i = parseInt(sel.getAttribute("data-idx"), 10);
        if(state.roster.学生[i]){
          state.roster.学生[i].状态 = sel.value;
          state.roster.更新时间 = new Date().toLocaleString("zh-CN");
          saveRoster();
          var chips = byId("statusChips"); if(chips) chips.innerHTML = statusChipsHtml();
          var meta = byId("rosterMeta"); if(meta) meta.textContent = rosterMetaHtml();
          toast("考勤已保存");
        }
      }
    });
    document.addEventListener("input", function(e){
      if(e.target.classList && e.target.classList.contains("inp-remark")){
        var i = parseInt(e.target.getAttribute("data-idx"), 10);
        if(state.roster.学生[i]) state.roster.学生[i].备注 = e.target.value;
      }
    });
    document.addEventListener("blur", function(e){
      if(e.target.classList && e.target.classList.contains("inp-remark")){
        state.roster.更新时间 = new Date().toLocaleString("zh-CN");
        saveRoster();
        var meta = byId("rosterMeta"); if(meta) meta.textContent = rosterMetaHtml();
      }
    }, true);
  }

  /* ---------------- 启动 ---------------- */
  function init(){
    if(!cloud){ document.body.innerHTML = '<p style="padding:40px;font:16px sans-serif">云端模块未加载，请检查脚本引用顺序。</p>'; return; }
    loadRoster();
    var savedRoom = loadSavedRoom();
    if(savedRoom && byId("inRoom")) byId("inRoom").value = savedRoom;
    refreshEnterHints();
    bindEvents();
    if(cloud.getIdentity()) enterApp();
  }
  if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  /* 供自动化检查 */
  window.ClassFlowApp = {
    parseRosterText: parseRosterText,
    guessMapping: guessMapping,
    getRoster: function(){ return state.roster; },
    getSnapshot: function(){ return cloud.snapshot(); }
  };
})();
