/* ===========================================================
   lib/roster-validator.js —— 名单导入健壮性校验（A1 核心逻辑）
   职责：把"数据校验"从 UI 渲染中剥离为纯函数，便于单测与复用。
   规则：
     1) 学号须为 8–12 位纯数字；非法 → 行号提示，跳过该行
     2) 学号重复 → 高亮该行，跳过该行（保留首次出现）
     3) 专业为空 → 填「未填写」并在预览标记
     4) 姓名为空 → 填「（未填）」并标记
     5) 汇总：成功 N 行 / 跳过 M 行，并给出每条跳过原因
   =========================================================== */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.CFRosterValidator = api;
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : null), function () {
  "use strict";

  var SID_RE = /^\d{8,12}$/;
  var STATUS = ["正常", "请假", "缺勤", "迟到", "早退", "其他"];

  function trim(v) { return String(v == null ? "" : v).trim(); }

  /**
   * 校验原始行数据。
   * @param {Array<Array<string>>} rows 原始表格行（不含表头）
   * @param {Object} mapping 列映射 {学号:i,姓名:i,专业:i,状态:i,备注:i,序号:i}
   * @param {Object} existing 已存在学号集合（追加模式去重），形如 {"20240001":true}
   * @returns {Object} {accepted, skipped, summary, seen}
   */
  function validate(rows, mapping, existing) {
    existing = existing || {};
    var seen = Object.create(null);
    Object.keys(existing).forEach(function (k) { seen[k] = true; });
    var accepted = [], skipped = [];
    var seq = 0;

    (rows || []).forEach(function (row, idx) {
      var lineNo = idx + 1; // 面向用户的行号（数据行从 1 计）
      var sid = mapping.学号 !== undefined ? trim(row[mapping.学号]) : "";
      var name = mapping.姓名 !== undefined ? trim(row[mapping.姓名]) : "";
      var major = mapping.专业 !== undefined ? trim(row[mapping.专业]) : "";
      var remark = mapping.备注 !== undefined ? trim(row[mapping.备注]) : "";
      var rawStatus = mapping.状态 !== undefined ? trim(row[mapping.状态]) : "";
      var no = mapping.序号 !== undefined ? trim(row[mapping.序号]) : "";
      var flags = [];

      if (!sid && !name) {
        skipped.push({ line: lineNo, sid: sid, name: name, reason: "空行：学号与姓名均为空" });
        return;
      }
      if (!SID_RE.test(sid)) {
        skipped.push({ line: lineNo, sid: sid, name: name,
          reason: "学号格式非法：" + (sid ? "“" + sid + "”非 8–12 位数字" : "学号为空") });
        return;
      }
      if (seen[sid]) {
        skipped.push({ line: lineNo, sid: sid, name: name, reason: "学号重复：" + sid + "（已存在或本表重复）" });
        return;
      }
      if (!major) { major = "未填写"; flags.push("专业缺省→未填写"); }
      if (!name) { name = "（未填）"; flags.push("姓名缺省→（未填）"); }

      seq += 1;
      seen[sid] = true;
      accepted.push({
        seq: no || seq,
        sid: sid,
        name: name,
        major: major,
        status: STATUS.indexOf(rawStatus) > -1 ? rawStatus : "正常",
        remark: remark,
        flags: flags
      });
    });

    return {
      accepted: accepted,
      skipped: skipped,
      summary: { success: accepted.length, skipped: skipped.length, total: (rows || []).length },
      seen: seen
    };
  }

  /** 供预览使用：给每一行判定状态，用于高亮 */
  function annotate(row, result, lineNo) {
    var hit = null;
    for (var i = 0; i < result.skipped.length; i++) {
      if (result.skipped[i].line === lineNo) { hit = result.skipped[i]; break; }
    }
    if (hit) return { level: "skip", reason: hit.reason };
    var sid = trim(row && row[arguments[3] || 0]);
    return { level: "ok" };
  }

  return { validate: validate, annotate: annotate, SID_RE: SID_RE, STATUS: STATUS };
});
