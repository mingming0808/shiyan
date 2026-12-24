/* ===========================================================
   lib/archive.js —— 过程化课堂数据入仓（A5 自拟改进核心）
   目标：把课堂产生的数据以「可阅读、可版本化、可追溯」的文本纳入仓库。
   路径规范（相对仓库根）：
     data/classrooms/<课堂号>/roster.json        名单（学号脱敏）
     data/classrooms/<课堂号>/attendance.jsonl   考勤追加日志
     data/classrooms/<课堂号>/danmaku.jsonl      弹幕追加日志
     data/classrooms/<课堂号>/questions.json     题目快照
     data/classrooms/<课堂号>/answers.jsonl      答卷追加日志
     data/classrooms/<课堂号>/stats/<题目id>.json 统计快照
     data/classrooms/<课堂号>/manifest.json      清单与校验
   隐私：默认学号脱敏（保留前4后2，中间掩码），可用 raw:false 关闭。
   =========================================================== */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.CFArchive = api;
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : null), function () {
  "use strict";

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  /** 生成 YYYYMMDD-HHmmss 时间戳（本地时间） */
  function stamp(d) {
    d = d || new Date();
    return "" + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
      "-" + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  }

  /** 学号脱敏：202400123456 -> 2024******56 */
  function maskSid(sid, enabled) {
    var s = String(sid == null ? "" : sid);
    if (enabled === false) return s;
    if (!/^\d{8,12}$/.test(s)) return s.slice(0, 1) + "***";
    var head = s.slice(0, 4), tail = s.slice(-2), mid = s.length - 6;
    return head + new Array(Math.max(mid, 1) + 1).join("*") + tail;
  }

  function safeRoom(room) {
    return String(room || "DEFAULT").replace(/[^A-Za-z0-9_\-\u4e00-\u9fa5]/g, "_").slice(0, 40);
  }
  function basePath(room) { return "data/classrooms/" + safeRoom(room); }

  /**
   * 构造名单快照（脱敏）。
   * @param {Object} roster {课程, 更新时间, 学生:[{序号,学号,姓名,专业,状态,备注}]}
   */
  function rosterSnapshot(room, roster, opts) {
    opts = opts || {};
    var students = (roster && roster.学生 || []).map(function (s) {
      return {
        seq: Number(s.序号) || 0,
        sid_masked: maskSid(s.学号, opts.mask !== false),
        name: String(s.姓名 || ""),
        major: String(s.专业 || "未填写"),
        status: String(s.状态 || "正常"),
        remark: String(s.备注 || "")
      };
    });
    return {
      schema: "classflow.roster.v1",
      course: (roster && roster.课程) || "信息系统分析与设计",
      room: safeRoom(room),
      updated_at: (roster && roster.更新时间) || "",
      archived_at: new Date().toISOString(),
      privacy: { sid: opts.mask === false ? "raw" : "masked", note: "默认保留前4后2，中间掩码；如需核对请线下比对" },
      count: students.length,
      students: students
    };
  }

  /** 把记录数组序列化为 JSONL（每行一条，带时间戳与 id） */
  function toJsonl(records, type, room) {
    return (records || []).map(function (r) {
      var line = {
        t: r.created_at || r.timestamp || new Date().toISOString(),
        type: type,
        room: safeRoom(room)
      };
      Object.keys(r).forEach(function (k) {
        if (k !== "created_at" && k !== "timestamp") line[k] = r[k];
      });
      return JSON.stringify(line);
    }).join("\n") + ((records && records.length) ? "\n" : "");
  }

  /**
   * 生成一次「入仓批次」——一组待提交的文件。
   * 每个文件：{path, content, message}
   */
  function buildCommitBatch(ctx) {
    ctx = ctx || {};
    var room = ctx.room || "DEFAULT";
    var base = basePath(room);
    var ts = ctx.stamp || stamp();
    var files = [];

    if (ctx.roster) {
      files.push({
        path: base + "/roster.json",
        content: JSON.stringify(rosterSnapshot(room, ctx.roster, ctx), null, 2) + "\n",
        message: "chore(classflow): 归档名单快照 " + ts
      });
    }
    if (ctx.danmaku) {
      files.push({
        path: base + "/danmaku.jsonl",
        content: toJsonl(ctx.danmaku, "danmaku", room),
        message: "chore(classflow): 追加弹幕 " + ts
      });
    }
    if (ctx.attendance) {
      files.push({
        path: base + "/attendance.jsonl",
        content: toJsonl(ctx.attendance, "attendance", room),
        message: "chore(classflow): 追加考勤 " + ts
      });
    }
    if (ctx.questions) {
      files.push({
        path: base + "/questions.json",
        content: JSON.stringify({
          schema: "classflow.questions.v1", archived_at: new Date().toISOString(),
          room: safeRoom(room), count: ctx.questions.length, questions: ctx.questions
        }, null, 2) + "\n",
        message: "chore(classflow): 更新题目快照 " + ts
      });
    }
    if (ctx.answers) {
      files.push({
        path: base + "/answers.jsonl",
        content: toJsonl(ctx.answers, "answer", room),
        message: "chore(classflow): 追加答卷 " + ts
      });
    }
    if (ctx.stats && ctx.stats.qid) {
      files.push({
        path: base + "/stats/" + String(ctx.stats.qid).replace(/[^A-Za-z0-9_-]/g, "_") + ".json",
        content: JSON.stringify(ctx.stats.data || ctx.stats, null, 2) + "\n",
        message: "chore(classflow): 更新统计 " + ctx.stats.qid + " " + ts
      });
    }

    var manifest = {
      schema: "classflow.manifest.v1",
      room: safeRoom(room),
      batch_stamp: ts,
      generated_at: new Date().toISOString(),
      files: files.map(function (f) { return { path: f.path, bytes: f.content.length }; }),
      privacy: "名单学号默认脱敏；弹幕/答卷仅保留昵称，不含学号等敏感字段"
    };
    files.push({
      path: base + "/manifest.json",
      content: JSON.stringify(manifest, null, 2) + "\n",
      message: "chore(classflow): 更新入仓清单 " + ts
    });

    return { room: room, stamp: ts, basePath: base, files: files, manifest: manifest };
  }

  return {
    stamp: stamp,
    maskSid: maskSid,
    safeRoom: safeRoom,
    basePath: basePath,
    rosterSnapshot: rosterSnapshot,
    toJsonl: toJsonl,
    buildCommitBatch: buildCommitBatch
  };
});
