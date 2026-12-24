/* ===========================================================
   ClassFlow Cloud · 师生双向互动数据层
   依赖：vendor/workbuddy-cloud-sdk.global.js（本地内置，CDN 兜底）
   说明：云端 SDK 不提供实时订阅，采用 2 秒轮询实现秒级同步。
   身份：课堂号 + 昵称；教师需口令，仅用于 UI 角色区分。
   =========================================================== */
(function(){
  "use strict";

  /* publicConfig 来自云服务开通返回值，可直接随静态站点分发 */
  /* 【A3 安全改进】移除前端明文口令 teacherCode，改为摘要 + 一次性课堂码双轨：
     - teacherDigest：SHA-256(口令)，源码中不含明文、控制台不输出凭据；
     - 一次性课堂码：教师每次进入课堂由服务端/本人生成，见 checkTeacherCode 说明。
     摘要 fc35… 对应口令的 SHA-256（口令值仅线下告知，不写入任何源码）。 */
  var CFG = {
    endpoint: "https://isad-classflow.app.workbuddy.host",
    oauthRelayBaseUrl: "https://www.workbuddy.cn/v2/as/genie-baas/oauth",
    publishableKey: "wbpk_toVO64kJ8hHUM8rxfKeMGi_DJbJQYTwlr8gceOzDv9EeggtRH553m6N",
    sdkLocal: "../vendor/workbuddy-cloud-sdk.global.js",
    sdkCdn: "https://cdn.jsdelivr.net/npm/@tencent-ai/workbuddy-cloud-sdk@dev/lib/index.global.js",
    teacherDigest: "fc35edd4e17fbae55db0044982031a459de67d19b4645db108698921698a92e4",
    defaultRoom: "ISAD",
    pollMs: 2000,
    maxPollFailures: 3   // 【A2】连续失败阈值，超过后降级停空转
  };

  var ID_KEY = "isad_classflow_live_identity_v1";
  var state = {
    client: null,
    readyPromise: null,
    identity: null
  };

  function loadScript(src){
    return new Promise(function(resolve, reject){
      var s = document.createElement("script");
      s.src = src;
      s.onload = function(){ resolve(true); };
      s.onerror = function(){ reject(new Error("加载失败：" + src)); };
      document.head.appendChild(s);
    });
  }
  function ensureClient(){
    if(state.client) return Promise.resolve(state.client);
    if(state.readyPromise) return state.readyPromise;
    state.readyPromise = (window.WorkBuddyCloud
        ? Promise.resolve(true)
        : loadScript(CFG.sdkLocal).catch(function(){ return loadScript(CFG.sdkCdn); })
      ).then(function(){
        if(!window.WorkBuddyCloud || typeof window.WorkBuddyCloud.createWorkBuddyCloud !== "function"){
          throw new Error("云端 SDK 未就绪");
        }
        state.client = window.WorkBuddyCloud.createWorkBuddyCloud({
          endpoint: CFG.endpoint,
          oauthRelayBaseUrl: CFG.oauthRelayBaseUrl,
          publishableKey: CFG.publishableKey
        });
        return state.client;
      }).catch(function(e){
        state.readyPromise = null;
        throw e;
      });
    return state.readyPromise;
  }

  function unwrap(res){
    if(res && res.error) throw new Error(res.error.message || "云端请求失败");
    return (res && res.data) || [];
  }
  function trim(v){ return String(v == null ? "" : v).trim(); }
  function roomOf(){ return (state.identity && state.identity.room) || CFG.defaultRoom; }

  function loadIdentity(){
    try {
      var raw = localStorage.getItem(ID_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      return obj && obj.role && obj.nickname ? obj : null;
    } catch(e){ return null; }
  }
  function setIdentity(role, room, nickname){
    state.identity = {role: role, room: trim(room) || CFG.defaultRoom, nickname: trim(nickname) || "同学"};
    try { localStorage.setItem(ID_KEY, JSON.stringify(state.identity)); } catch(e){}
    return state.identity;
  }
  function clearIdentity(){
    state.identity = null;
    try { localStorage.removeItem(ID_KEY); } catch(e){}
  }
  /* 【A3】不可逆哈希校验：源码/控制台均不出现明文口令。
     依赖 lib/sha256.js（须在本文件之前加载）。若未加载则拒绝校验。
     一次性课堂码：校验通过后签发 6 位临时码写入本会话，UΙ 说明安全边界。 */
  function checkTeacherCode(code){
    var lib = window.CFSHA256;
    if(!lib || typeof lib.sha256 !== "function"){
      console.warn("[ClassFlow] 摘要库未加载，教师校验不可用（安全降级）");
      return false;
    }
    var digest = lib.sha256(trim(code));
    return lib.equal(digest, CFG.teacherDigest);
  }
  function issueOneTimeCode(){
    var arr = new Uint32Array(1);
    if(window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(arr);
    else arr[0] = Math.floor(Math.random() * 0xffffffff);
    var code = String(arr[0] % 1000000);
    while(code.length < 6) code = "0" + code;
    try { sessionStorage.setItem("isad_classflow_onetime_code", code); } catch(e){}
    return code;
  }
  function getOneTimeCode(){
    try { return sessionStorage.getItem("isad_classflow_onetime_code") || ""; } catch(e){ return ""; }
  }

  /* ---------------- 弹幕 ---------------- */
  function sendDanmaku(text){
    var id = state.identity;
    if(!id) return Promise.reject(new Error("请先进入课堂"));
    var content = trim(text).slice(0, 200);
    if(!content) return Promise.reject(new Error("弹幕内容不能为空"));
    return ensureClient().then(function(c){
      return c.database.from("cf_danmaku").insert({
        room: id.room, content: content, nickname: id.nickname, visible: true
      }).select("id, content, nickname, created_at");
    }).then(unwrap);
  }
  function fetchDanmaku(sinceId, limit){
    var n = parseInt(sinceId, 10) || 0;
    return ensureClient().then(function(c){
      var q = c.database.from("cf_danmaku")
        .select("id, room, content, nickname, visible, created_at")
        .eq("room", roomOf())
        .gt("id", n)
        .order("id", {ascending:true})
        .limit(Math.min(parseInt(limit, 10) || 50, 100));
      return q;
    }).then(unwrap);
  }
  function hideDanmaku(id){
    if(!state.identity || state.identity.role !== "teacher") return Promise.reject(new Error("仅教师可隐藏弹幕"));
    return ensureClient().then(function(c){
      return c.database.from("cf_danmaku").update({visible:false}).eq("id", id).select("id, visible");
    }).then(unwrap);
  }
  /* 撤销隐藏：教师端防误触，恢复后学生端重新可见 */
  function restoreDanmaku(id){
    if(!state.identity || state.identity.role !== "teacher") return Promise.reject(new Error("仅教师可恢复弹幕"));
    return ensureClient().then(function(c){
      return c.database.from("cf_danmaku").update({visible:true}).eq("id", id).select("id, visible");
    }).then(unwrap);
  }

  /* ---------------- 题目 ---------------- */
  function publishQuestion(q){
    if(!state.identity || state.identity.role !== "teacher") return Promise.reject(new Error("仅教师可发布题目"));
    var stem = trim(q.stem).slice(0, 500);
    if(!stem) return Promise.reject(new Error("题干不能为空"));
    var payload = {
      room: roomOf(),
      stem: stem,
      options: JSON.stringify((q.options || []).map(function(o){ return trim(o).slice(0, 120); }).filter(Boolean)),
      answer_index: parseInt(q.answer_index, 10) >= 0 ? parseInt(q.answer_index, 10) : 0,
      explanation: trim(q.explanation || "").slice(0, 500),
      published: true,
      updated_at: new Date().toISOString()
    };
    return ensureClient().then(function(c){
      return c.database.from("cf_questions").insert(payload).select("id, stem, options, published, created_at");
    }).then(unwrap);
  }
  function fetchQuestions(sinceId){
    var n = parseInt(sinceId, 10) || 0;
    return ensureClient().then(function(c){
      return c.database.from("cf_questions")
        .select("id, room, stem, options, published, created_at")
        .eq("room", roomOf())
        .eq("published", true)
        .gt("id", n)
        .order("id", {ascending:true})
        .limit(100);
    }).then(unwrap);
  }
  function withdrawQuestion(id){
    if(!state.identity || state.identity.role !== "teacher") return Promise.reject(new Error("仅教师可撤回题目"));
    return ensureClient().then(function(c){
      return c.database.from("cf_questions").update({published:false, updated_at:new Date().toISOString()}).eq("id", id).select("id, published");
    }).then(unwrap);
  }

  /* ---------------- 答卷 ---------------- */
  function submitAnswer(questionId, choice){
    if(!state.identity) return Promise.reject(new Error("请先进入课堂"));
    var qid = parseInt(questionId, 10);
    var idx = parseInt(choice, 10);
    if(!qid || idx < 0) return Promise.reject(new Error("作答无效"));
    return ensureClient().then(function(c){
      return c.database.from("cf_answers").insert({
        question_id: qid, room: roomOf(), display_name: state.identity.nickname, choice: idx
      }).select("id, question_id, choice, created_at");
    }).then(unwrap);
  }
  function fetchAnswers(questionId){
    return ensureClient().then(function(c){
      return c.database.from("cf_answers")
        .select("id, question_id, display_name, choice, created_at")
        .eq("room", roomOf())
        .eq("question_id", parseInt(questionId, 10))
        .order("id", {ascending:true})
        .limit(500);
    }).then(unwrap);
  }

  /* ---------------- 轮询调度（A2 可靠性增强） ----------------
     改进点：
     1) 防叠加：同一 poll 实例只有一个定时器，stop() 幂等；
     2) 失败降级：连续失败达阈值后停止空转并通知上层（回调 onDegrade）；
     3) 可见性补拉：窗口从隐藏恢复可见时立即补一次（监听 visibilitychange）；
     4) 去重：由上层基于已见最大 id 完成（见 classflow.js startLiveSync）。 */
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
      if(document.visibilityState === "visible" && !stopped && !degraded){
        run(); // 补拉一次
      }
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

  state.identity = loadIdentity();

  window.ClassFlowCloud = {
    config: CFG,
    ready: ensureClient,
    getIdentity: function(){ return state.identity; },
    setIdentity: setIdentity,
    clearIdentity: clearIdentity,
    checkTeacherCode: checkTeacherCode,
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
    poll: poll
  };
})();
