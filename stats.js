/* ===========================================================
   lib/stats.js —— 答题统计增强 + 公平性机制（A4 / A5 核心逻辑）
   · summarizeAnswers：各选项人数/占比、正确率、空状态
   · toCsv：统计结果导出 CSV（含 UTF-8 BOM 便于 Excel 打开）
   · reproducibleRollCall：可复现随机点名（种子 + 稳定哈希，同种子同结果）
   · dedupeAnswers：按身份识别重复作答，识别代答
   =========================================================== */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.CFStats = api;
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : null), function () {
  "use strict";

  var LETTERS = ["A", "B", "C", "D", "E", "F"];

  /**
   * 统计一份答卷。
   * @param {Array} rows 答卷 [{display_name, choice, ...}]
   * @param {Object} question {options:[...], answer_index:number}
   * @returns {Object} {total, counts, percents, correctCount, accuracy, empty, byOption}
   */
  function summarizeAnswers(rows, question) {
    rows = Array.isArray(rows) ? rows : [];
    question = question || {};
    var options = Array.isArray(question.options) ? question.options : [];
    var nOpt = Math.max(options.length, 4);
    var counts = new Array(nOpt).fill(0);
    var validTotal = 0;

    rows.forEach(function (r) {
      var idx = Number(r && r.choice);
      if (isFinite(idx) && idx >= 0 && idx < nOpt) { counts[idx]++; validTotal++; }
    });

    var answerIndex = Number(question.answer_index);
    var hasKey = isFinite(answerIndex) && answerIndex >= 0;
    var correctCount = hasKey ? counts[answerIndex] : 0;
    var total = rows.length;
    var empty = total === 0;

    var percents = counts.map(function (c) { return validTotal ? +(c * 100 / validTotal).toFixed(1) : 0; });
    var byOption = counts.map(function (c, i) {
      return {
        letter: LETTERS[i] || String(i + 1),
        label: options[i] || "",
        count: c,
        percent: percents[i],
        correct: hasKey && i === answerIndex
      };
    });

    return {
      total: total,
      validTotal: validTotal,
      counts: counts,
      percents: percents,
      correctCount: correctCount,
      accuracy: validTotal ? +(correctCount * 100 / validTotal).toFixed(1) : 0,
      empty: empty,
      hasKey: hasKey,
      answerIndex: answerIndex,
      byOption: byOption
    };
  }

  /** CSV 转义：含逗号/引号/换行则加引号并转义内部引号 */
  function csvCell(v) {
    var s = String(v == null ? "" : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /** 将统计结果转为 CSV 文本（带 BOM） */
  function toCsv(questionId, summary) {
    var lines = [];
    lines.push(["题目", "题目#" + questionId].map(csvCell).join(","));
    lines.push(["总作答数", summary.total].map(csvCell).join(","));
    lines.push(["有效作答数", summary.validTotal].map(csvCell).join(","));
    lines.push(["正确率(%)", summary.accuracy].map(csvCell).join(","));
    lines.push("");
    lines.push(["选项", "内容", "人数", "占比(%)", "是否正确"].map(csvCell).join(","));
    summary.byOption.forEach(function (o) {
      lines.push([o.letter, o.label, o.count, o.percent, o.correct ? "是" : "否"].map(csvCell).join(","));
    });
    return "\ufeff" + lines.join("\r\n") + "\r\n";
  }

  /** FNV-1a 32 位字符串哈希（用于稳定种子，不用于安全） */
  function fnv1a(str) {
    var h = 0x811c9dc5;
    str = String(str);
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  /** mulberry32 伪随机数生成器 */
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * 可复现随机点名：相同 classId + seed + 名单 → 相同结果。
   * @param {Array} students [{sid,name,...}]
   * @param {string} seedText 种子文本（如课堂号+日期）
   * @param {number} count 抽取人数
   */
  function reproducibleRollCall(students, seedText, count) {
    var list = (students || []).slice();
    var rand = mulberry32(fnv1a(String(seedText || "")));
    // Fisher-Yates 稳定洗牌
    for (var i = list.length - 1; i > 0; i--) {
      var j = Math.floor(rand() * (i + 1));
      var tmp = list[i]; list[i] = list[j]; list[j] = tmp;
    }
    var n = Math.max(0, Math.min(parseInt(count, 10) || 1, list.length));
    return {
      seedText: String(seedText || ""),
      seedHash: fnv1a(String(seedText || "")),
      count: n,
      poolSize: list.length,
      picked: list.slice(0, n).map(function (s, idx) {
        return { drawOrder: idx + 1, sid: s.sid || s.学号 || "", name: s.name || s.姓名 || "" };
      }),
      order: list.map(function (s) { return s.sid || s.学号 || s.name || s.姓名 || ""; })
    };
  }

  /**
   * 重复作答/代答识别：同一身份对同一题多次提交。
   * @param {Array} rows [{question_id, display_name, choice, created_at}]
   * @returns {Object} {clean, duplicates, byKey}
   */
  function dedupeAnswers(rows) {
    var byKey = Object.create(null), duplicates = [], clean = [];
    (rows || []).forEach(function (r) {
      var key = (r.question_id || r.qid || "") + "::" + (r.display_name || r.nickname || "匿名");
      if (byKey[key]) {
        duplicates.push({ key: key, first: byKey[key], later: r });
      } else {
        byKey[key] = r;
        clean.push(r);
      }
    });
    return { clean: clean, duplicates: duplicates, byKey: byKey };
  }

  return {
    summarizeAnswers: summarizeAnswers,
    toCsv: toCsv,
    csvCell: csvCell,
    fnv1a: fnv1a,
    mulberry32: mulberry32,
    reproducibleRollCall: reproducibleRollCall,
    dedupeAnswers: dedupeAnswers,
    LETTERS: LETTERS
  };
});
