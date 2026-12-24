/* ===========================================================
   mock-cloud.js —— 本地课堂云端（演示 / 测试用）
   目的：期末上机考试期间禁止写线上生产云端数据（题目 1.2-3），
        本模块在浏览器 localStorage 中模拟 classflow-cloud.js 的三表，
        对外暴露【完全相同的方法签名】，可在两者间无缝切换。

   接口契约（与 classflow-cloud.js 一致）：
     ready / getIdentity / setIdentity / clearIdentity
     checkTeacherCode / issueOneTimeCode / getOneTimeCode
     sendDanmaku / fetchDanmaku / hideDanmaku / restoreDanmaku
     publishQuestion / fetchQuestions / withdrawQuestion
     submitAnswer / fetchAnswers
     poll
   额外（仅演示）：resetRoom / snapshot / config.storageKey
   数据模型：
     cf_danmaku  {id,room,content,nickname,visible,created_at}
     cf_questions{id,room,stem,options(JSON),answer_index,explanation,published,created_at}
     cf_answers  {id,question_id,room,display_name,choice,created_at}
   =========================================================== */
(function(){
  "use strict";

  var CFG = {
    defaultRoom: "ISAD-DEMO",
    pollMs: 1800,
    maxPollFailures: 3,
    // 与线上 classflow-cloud.js 保持同一摘要：SHA-256('ClassFlow@2026!')
    teacherDigest: "fc35edd4e17fbae55db0044982031a459de67d19b4645db108698921698a92e4",
    storageKey: "isad_classflow_mockdb_v1",
    identityKey: "isad_classflow_live_identity_v1",
    onetimeKey: "isad_classflow_onetime_code",
    // 用户自定义教师口令摘要（只存 SHA-256，绝不存明文）
    teacherCodeKey: "isad_classflow_teacher_digest_v1"
  };

  var TABLES = ["cf_danmaku", "cf_questions", "cf_answers"];
  var ID_KEY = CFG.identityKey;
  var state = { identity: null };

  function trim(v){ return String(v == null ? "" : v).trim(); }
  function now(){ return new Date().toISOString(); }

  /* ---------------- 存储层 ---------------- */
  function loadDb(){
    try {
      var raw = localStorage.getItem(CFG.storageKey);
      var db = raw ? JSON.parse(raw) : null;
      if(!db || typeof db !== "object") db = {};
      TABLES.forEach(function(t){ if(!Array.isArray(db[t])) db[t] = []; });
      if(typeof db.seq !== "object" || db.seq === null) db.seq = {};
      return db;
    } catch(e){
      var fresh = {seq:{}};
      TABLES.forEach(function(t){ fresh[t] = []; });
      return fresh;
    }
  }
  function saveDb(db){
    try { localStorage.setItem(CFG.storageKey, JSON.stringify(db)); }
    catch(e){ throw new Error("本地存储写入失败（可能已满或隐私模式）"); }
    return db;
  }
  function nextId(db, table){
    db.seq[table] = (db.seq[table] || 0) + 1;
    return db.seq[table];
  }
  function roomOf(){ return (state.identity && state.identity.room) || CFG.defaultRoom; }

  /* ---------------- 身份与鉴权 ---------------- */
  function loadIdentity(){
    try {
      var raw = localStorage.getItem(ID_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      return obj && obj.role && obj.nickname ? obj : null;
    } catch(e){ return null; }
  }
  function setIdentity(role, room, nickname){
    state.identity = {
      role: role === "teacher" ? "teacher" : "student",
      room: trim(room) || CFG.defaultRoom,
      nickname: trim(nickname) || "同学"
    };
    try { localStorage.setItem(ID_KEY, JSON.stringify(state.identity)); } catch(e){}
    return state.identity;
  }
  function clearIdentity(){
    state.identity = null;
    try { localStorage.removeItem(ID_KEY); } catch(e){}
  }
  /* ---------------- 教师口令：默认摘要 + 用户自定义摘要 ---------------- */
  /* 明文永不落盘：设置时只保存 SHA-256 摘要到 localStorage */
  function getCustomTeacherDigest(){
    try { return trim(localStorage.getItem(CFG.teacherCodeKey)); } catch(e){ return ""; }
  }
  function hasCustomTeacherCode(){ return !!getCustomTeacherDigest(); }
  /** 设置教师口令：只存摘要，返回摘要前 12 位供界面提示 */
  function setTeacherCode(code){
    var lib = window.CFSHA256;
    var text = trim(code);
    if(!lib || typeof lib.sha256 !== "function") throw new Error("摘要库未加载，无法设置口令");
    if(text.length < 4) throw new Error("口令至少 4 个字符");
    var digest = lib.sha256(text);
    try { localStorage.setItem(CFG.teacherCodeKey, digest); }
    catch(e){ throw new Error("本地存储写入失败，口令未保存"); }
    return digest.slice(0, 12);
  }
  function clearCustomTeacherCode(){
    try { localStorage.removeItem(CFG.teacherCodeKey); } catch(e){}
  }
  /** 不可逆哈希校验：默认口令与用户自定义口令均可进入；源码/控制台均不出现明文 */
  function checkTeacherCode(code){
    var lib = window.CFSHA256;
    if(!lib || typeof lib.sha256 !== "function"){
      console.warn("[MockCloud] 摘要库未加载，教师校验不可用（安全降级）");
      return false;
    }
    var digest = lib.sha256(trim(code));
    if(lib.equal(digest, CFG.teacherDigest)) return true;      // 默认演示口令
    var custom = getCustomTeacherDigest();
    return !!(custom && lib.equal(digest, custom));             // 用户自定义口令
  }
  function issueOneTimeCode(){
    var arr = new Uint32Array(1);
    if(window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(arr);
    else arr[0] = Math.floor(Math.random() * 0xffffffff);
    var code = String(arr[0] % 1000000);
    while(code.length < 6) code = "0" + code;
    try { sessionStorage.setItem(CFG.onetimeKey, code); } catch(e){}
    return code;
  }
  function getOneTimeCode(){
    try { return sessionStorage.getItem(CFG.onetimeKey) || ""; } catch(e){ return ""; }
  }

  /* ---------------- 弹幕 ---------------- */
  /* 第二参数 nickname 可选：用于教师端单人演示时模拟学生发言；不传则用当前身份昵称 */
  function sendDanmaku(text, nickname){
    if(!state.identity) return Promise.reject(new Error("请先进入课堂"));
    var content = trim(text).slice(0, 200);
    if(!content) return Promise.reject(new Error("弹幕内容不能为空"));
    var db = loadDb();
    var who = trim(nickname) || state.identity.nickname;
    var row = { id: nextId(db, "cf_danmaku"), room: roomOf(), content: content,
                nickname: who, role: who === state.identity.nickname ? state.identity.role : "student",
                visible: true, created_at: now() };
    db.cf_danmaku.push(row);
    saveDb(db);
    return Promise.resolve([row]);
  }
  function fetchDanmaku(afterId, limit){
    var n = parseInt(afterId, 10) || 0;
    var db = loadDb();
    var rows = db.cf_danmaku.filter(function(r){ return r.room === roomOf() && r.id > n; })
      .sort(function(a,b){ return a.id - b.id; }).slice(0, limit || 200);
    return Promise.resolve(rows);
  }
  function hideDanmaku(id){
    if(!state.identity || state.identity.role !== "teacher") return Promise.reject(new Error("仅教师可隐藏弹幕"));
    var db = loadDb();
    var hit = null;
    db.cf_danmaku.forEach(function(r){ if(String(r.id) === String(id)){ r.visible = false; hit = r; } });
    saveDb(db);
    return Promise.resolve(hit ? [hit] : []);
  }
  /* 撤销隐藏：教师端防误触，恢复后学生端重新可见 */
  function restoreDanmaku(id){
    if(!state.identity || state.identity.role !== "teacher") return Promise.reject(new Error("仅教师可恢复弹幕"));
    var db = loadDb();
    var hit = null;
    db.cf_danmaku.forEach(function(r){ if(String(r.id) === String(id)){ r.visible = true; hit = r; } });
    saveDb(db);
    return Promise.resolve(hit ? [hit] : []);
  }

  /* ---------------- 题目 ---------------- */
  function publishQuestion(q){
    if(!state.identity || state.identity.role !== "teacher") return Promise.reject(new Error("仅教师可发布题目"));
    var stem = trim(q.stem).slice(0, 500);
    if(!stem) return Promise.reject(new Error("题干不能为空"));
    var options = (q.options || []).map(function(o){ return trim(o).slice(0, 120); }).filter(Boolean);
    var duration = parseInt(q.duration_sec, 10);
    if(!isFinite(duration) || duration < 0) duration = 0;
    duration = Math.min(duration, 3600); // 最长 1 小时，0 表示不限时
    var created = now();
    var deadline = duration > 0 ? new Date(Date.now() + duration * 1000).toISOString() : null;
    var db = loadDb();
    var row = {
      id: nextId(db, "cf_questions"), room: roomOf(), stem: stem,
      options: JSON.stringify(options),
      answer_index: parseInt(q.answer_index, 10) >= 0 ? parseInt(q.answer_index, 10) : 0,
      explanation: trim(q.explanation),
      duration_sec: duration, deadline: deadline,
      published: true, updated_at: created, created_at: created
    };
    db.cf_questions.push(row);
    saveDb(db);
    return Promise.resolve([row]);
  }
  function fetchQuestions(afterId){
    var n = parseInt(afterId, 10) || 0;
    var db = loadDb();
    var rows = db.cf_questions.filter(function(r){
      return r.room === roomOf() && r.published !== false && r.id > n;
    }).sort(function(a,b){ return a.id - b.id; });
    return Promise.resolve(rows);
  }
  function withdrawQuestion(id){
    if(!state.identity || state.identity.role !== "teacher") return Promise.reject(new Error("仅教师可撤回题目"));
    var db = loadDb();
    var hit = null;
    db.cf_questions.forEach(function(r){
      if(String(r.id) === String(id)){ r.published = false; r.updated_at = now(); hit = r; }
    });
    saveDb(db);
    return Promise.resolve(hit ? [hit] : []);
  }

  /* ---------------- 答卷 ---------------- */
  function submitAnswer(questionId, choice){
    if(!state.identity) return Promise.reject(new Error("请先进入课堂"));
    var qid = parseInt(questionId, 10);
    var idx = parseInt(choice, 10);
    if(!qid || idx < 0) return Promise.reject(new Error("作答无效"));
    var db = loadDb();
    // 超时校验放在云端层：即使绕过前端倒计时也不能提交
    var q = db.cf_questions.filter(function(r){ return r.id === qid; })[0];
    if(q && q.deadline && Date.parse(q.deadline) < Date.now()){
      return Promise.reject(new Error("本题已超时，无法提交"));
    }
    var row = { id: nextId(db, "cf_answers"), question_id: qid, room: roomOf(),
                display_name: state.identity.nickname, choice: idx, created_at: now() };
    db.cf_answers.push(row);
    saveDb(db);
    return Promise.resolve([row]);
  }
  function fetchAnswers(questionId){
    var qid = parseInt(questionId, 10);
    var db = loadDb();
    var rows = db.cf_answers.filter(function(r){
      return r.room === roomOf() && r.question_id === qid;
    }).sort(function(a,b){ return a.id - b.id; });
    return Promise.resolve(rows);
  }

  /* ---------------- 轮询（与 classflow-cloud.js:poll 同款可靠性机制） ---------------- */
  function poll(task, ms, opts){
    opts = opts || {};
    var timer = null, stopped = false, inFlight = false, failures = 0, degraded = false;
    var interval = ms || CFG.pollMs;
    var maxFail = opts.maxFailures || CFG.maxPollFailures;
    function run(){
      if(stopped || degraded || inFlight) return;
      inFlight = true;
      Promise.resolve().then(task).then(function(){
        failures = 0;
        if(typeof opts.onSuccess === "function") opts.onSuccess();
      }).catch(function(err){
        failures++;
        if(typeof opts.onError === "function") opts.onError(err, failures);
        if(failures >= maxFail && !degraded){
          degraded = true;
          if(timer){ clearInterval(timer); timer = null; }
          if(typeof opts.onDegrade === "function") opts.onDegrade(failures);
        }
      }).then(function(){ inFlight = false; });
    }
    function onVisible(){
      if(document.visibilityState === "visible" && !stopped && !degraded) run();
    }
    run();
    timer = setInterval(run, interval);
    document.addEventListener("visibilitychange", onVisible);
    return function stop(){
      if(stopped) return;
      stopped = true;
      if(timer){ clearInterval(timer); timer = null; }
      document.removeEventListener("visibilitychange", onVisible);
    };
  }

  /* ---------------- 演示辅助（线上版没有） ---------------- */
  function resetRoom(room){
    var db = loadDb();
    var target = room || roomOf();
    TABLES.forEach(function(t){ db[t] = db[t].filter(function(r){ return r.room !== target; }); });
    saveDb(db);
    return true;
  }
  function snapshot(){
    var db = loadDb();
    return {
      room: roomOf(),
      danmaku: db.cf_danmaku.filter(function(r){ return r.room === roomOf(); }),
      questions: db.cf_questions.filter(function(r){ return r.room === roomOf(); }),
      answers: db.cf_answers.filter(function(r){ return r.room === roomOf(); })
    };
  }

  state.identity = loadIdentity();

  window.ClassFlowCloud = {
    config: CFG,
    ready: function(){ return Promise.resolve(true); },
    getIdentity: function(){ return state.identity; },
    setIdentity: setIdentity,
    clearIdentity: clearIdentity,
    checkTeacherCode: checkTeacherCode,
    setTeacherCode: setTeacherCode,
    hasCustomTeacherCode: hasCustomTeacherCode,
    clearCustomTeacherCode: clearCustomTeacherCode,
    issueOneTimeCode: issueOneTimeCode,
    getOneTimeCode: getOneTimeCode,
    sendDanmaku: sendDanmaku,
    fetchDanmaku: fetchDanmaku,
    hideDanmaku: hideDanmaku,
    restoreDanmaku: restoreDanmaku,
    publishQuestion: publishQuestion,
    fetchQuestions: fetchQuestions,
    withdrawQuestion: withdrawQuestion,
    submitAnswer: submitAnswer,
    fetchAnswers: fetchAnswers,
    poll: poll,
    /* 演示辅助 */
    resetRoom: resetRoom,
    snapshot: snapshot
  };
})();
