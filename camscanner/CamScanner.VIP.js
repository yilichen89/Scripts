/**
 * 扫描全能王 · 会员权益完整注入（Loon 版）
 *
 * 原作: your98k / Rule-Hub —— Stash 覆盖版 CamScanner.VIP.stoverride v2.1.0
 * 移植: 仅替换参数读取与输出方式，注入逻辑与原版逐条一致
 *
 * 与原版的关键差异（Loon 适配）:
 *   1. Loon 新版 [Script] 的对象参数 {${a},${b}} 使 $argument 直接是 Object，
 *      不再是 JSON 字符串。原版的 JSON.parse 会直接抛错，这里按类型分派。
 *   2. 兼容旧版 argument=[{a},{b}] 的数组形态，以及被显式写成字符串的形态。
 *   3. 日志走 console.log，在 Loon 的「日志」里看。
 *
 * 为什么不能整包 mock:
 *   只替换会员标识会丢掉配额字段（ocr_balance / pdfword_balance 等），
 *   App 显示会员但高级功能仍按免费额度走。本脚本在服务器真实响应上做增量补写。
 */

(function () {
  var DEFAULT_EXPIRY = 2013017600;   // 2033-10-15，int32 安全区，留 4.3 年余量
  var DEFAULT_QUOTA = 9999999;
  var PURCHASE_DATE = 1609897624;    // 页面里 initial_tm 的真实值，保持一致更自然

  function trim(s) {
    return String(s === undefined || s === null ? '' : s).replace(/^\s+|\s+$/g, '');
  }

  var cfg = { enable: true, expiry: DEFAULT_EXPIRY, quota: DEFAULT_QUOTA, verbose: false };

  // ── 参数读取：对象 / 数组 / JSON 字符串 / 缺省，四种形态都要能吃 ──────────
  function readCfg(raw) {
    if (raw === undefined || raw === null || raw === '') return;

    if (typeof raw === 'object') {
      if (Object.prototype.toString.call(raw) === '[object Array]') {
        // 旧版 argument=[{enable},{expiry},{quota},{verbose}]，按声明顺序取
        if (raw.length >= 1 && (raw[0] === false || raw[0] === 'false')) cfg.enable = false;
        if (raw.length >= 2) {
          var ae = parseInt(raw[1], 10);
          if (ae > 0 && ae < 2147483647) cfg.expiry = ae;
        }
        if (raw.length >= 3) {
          var aq = parseInt(raw[2], 10);
          if (aq > 0) cfg.quota = aq;
        }
        if (raw.length >= 4 && (raw[3] === true || raw[3] === 'true')) cfg.verbose = true;
        return;
      }
      if (raw.enable === false || raw.enable === 'false') cfg.enable = false;
      if (raw.verbose === true || raw.verbose === 'true') cfg.verbose = true;
      var e = parseInt(raw.expiry, 10);
      if (e > 0 && e < 2147483647) cfg.expiry = e;
      var q = parseInt(raw.quota, 10);
      if (q > 0) cfg.quota = q;
      return;
    }

    if (typeof raw === 'string') {
      var s = trim(raw);
      if (s.charAt(0) === '{') {
        try {
          readCfg(JSON.parse(s));
        } catch (err) {
          /* 参数坏了走默认值，不影响放行 */
        }
      }
    }
  }

  try {
    readCfg(typeof $argument === 'undefined' ? null : $argument);
  } catch (err) {
    /* 参数异常不阻断主流程 */
  }

  function log(msg) {
    try {
      if (cfg.verbose) console.log('camscanner: ' + msg);
    } catch (err) {
      /* 日志失败不影响主流程 */
    }
  }

  if (!cfg.enable) {
    log('disabled');
    $done({});
    return;
  }

  var body = ($response && $response.body) || '';
  if (typeof body !== 'string' || body === '') {
    log('skip: empty body');
    $done({});
    return;
  }

  var root;
  try {
    root = JSON.parse(body);
  } catch (err) {
    log('skip: not json');
    $done({});
    return;
  }
  if (!root || typeof root !== 'object') {
    log('skip: not object');
    $done({});
    return;
  }

  function isObj(v) {
    return !!v && typeof v === 'object' && Object.prototype.toString.call(v) !== '[object Array]';
  }

  // 业务错误码不是 0 时不碰，避免把报错响应改成「成功」
  if (root.ret !== undefined && root.ret !== null && String(root.ret) !== '0' && String(root.ret) !== '') {
    log('skip: ret=' + root.ret);
    $done({});
    return;
  }

  // ── 定位容器：正常是 data，个别形态把会员字段直接放根上 ──────────────────
  var d = isObj(root.data) ? root.data : null;

  // ── 找会员节点：按结构认，不认死键名 ────────────────────────────────────
  // 已实测的形态: data.psnl_vip_property / data.cs_vip / data.vip_property /
  //              psnl_vip_property 为 JSON 字符串 / data 为空对象
  function looksLikeVip(v) {
    if (!isObj(v)) return false;
    if ('vip_type' in v || 'is_super_vip' in v || 'svip' in v) return true;
    if ('expiry' in v && ('grade' in v || 'group1_paid' in v || 'auto_renewal' in v)) return true;
    return false;
  }

  var vip = null;
  var vipKey = '';

  function scan(container, depth) {
    if (!isObj(container) || depth > 2 || vip) return;
    var keys = Object.keys(container);
    // 第一优先：名字明确指向会员属性的键
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = container[k];
      if (!isObj(v)) continue;
      if (/vip_property|^cs_vip$/i.test(k)) {
        vip = v;
        vipKey = k;
        return;
      }
    }
    // 第二优先：结构上像会员节点
    for (var j = 0; j < keys.length; j++) {
      var k2 = keys[j];
      if (looksLikeVip(container[k2])) {
        vip = container[k2];
        vipKey = k2;
        return;
      }
    }
    // 第三优先：往下一层找（data 里可能还套一层）
    for (var m = 0; m < keys.length; m++) {
      var v2 = container[keys[m]];
      if (isObj(v2)) scan(v2, depth + 1);
      if (vip) return;
    }
  }

  if (d) {
    scan(d, 0);
  } else {
    scan(root, 0);
  }

  // 字符串形态：会员属性被二次编码成 JSON 字符串
  var vipAsString = false;
  var vipHolder = null;
  if (!vip) {
    var holder = d || root;
    var cands = Object.keys(holder);
    for (var ci = 0; ci < cands.length; ci++) {
      var cv = holder[cands[ci]];
      if (typeof cv === 'string' && cv.charAt(0) === '{') {
        try {
          var parsed = JSON.parse(cv);
          if (looksLikeVip(parsed)) {
            vip = parsed;
            vipKey = cands[ci];
            vipAsString = true;
            vipHolder = holder;
            break;
          }
        } catch (err) {
          /* 不是 JSON，跳过 */
        }
      }
    }
  }

  // 兜底：重建容器与节点。到这里说明服务器没下发会员字段（或下发了空结构）
  if (!d) {
    // 会员节点原来挂在根上时，建出 data 后把它挪进去 —— 客户端读的是 data 层
    var hadAtRoot = vipKey && vipKey in root;
    d = {};
    root.data = d;
    if (hadAtRoot) {
      d[vipKey] = vip;
      delete root[vipKey];
    }
  }
  if (!vip) {
    vipKey = 'psnl_vip_property';
    vip = {};
    d[vipKey] = vip;
    log('create: no vip node, building ' + vipKey);
  } else {
    log('found: vip node at ' + vipKey);
  }

  // ── 1. 会员属性：按真实响应结构逐字段补齐 ────────────────────────────
  vip.expiry = cfg.expiry;          // 数字类型，与服务器一致（不是字符串）
  vip.vip_type = 'vip';             // 真实值 nonvip → vip
  vip.svip = 1;                     // 超级会员
  vip.is_super_vip = 1;
  vip.pc_vip = 1;
  vip.grade = 1;                    // 最高等级
  vip.auto_renewal = false;         // 不走自动续费，避免客户端去查订阅
  vip.in_trial = 0;
  vip.pending = 0;
  vip.inherited_flag = 0;
  vip.nxt_renew_tm = 0;
  vip.ys_first_pay = 0;
  vip.ms_first_pay = 0;
  vip.group1_paid = 1;
  vip.group2_paid = 1;
  if (!vip.initial_tm || vip.initial_tm === '0') vip.initial_tm = String(PURCHASE_DATE);
  if (!vip.renew_method) vip.renew_method = 'appstore';
  if (!vip.last_payment_method) vip.last_payment_method = 'appstore';
  if (!isObj(vip.vip_level_info)) {
    vip.vip_level_info = { create_time: 0, level: 0, score: 0, next_score: 0 };
  }
  vip.vip_level_info.level = 1;
  if (!isObj(vip.level_info)) vip.level_info = {};

  // ── 2. 配额：改成大值，避免「额度用尽」弹窗 ──────────────────────────
  // 字符串型与数字型都要处理：真实响应里两种类型混用。
  // 缺字段时补上，否则新版本新增的额度项仍是 0，功能照旧不可用。
  function setQuota(key, val) {
    if (key in d) {
      d[key] = typeof d[key] === 'string' ? String(val) : val;
      return;
    }
    d[key] = val;
  }

  // 两个 property_id 清单里出现过的全部额度项
  var QUOTA_KEYS = [
    'ocr_balance', 'login_ocr_balance', 'no_login_ocr_balance',
    'pdfword_balance', 'bookmode_balance', 'fax_balance', 'points',
    'trans_count', 'upload_pdf', 'patting_count', 'excel_count',
    'watermarks_count', 'greetcard', 'profile_card_count'
  ];
  for (var qi = 0; qi < QUOTA_KEYS.length; qi++) setQuota(QUOTA_KEYS[qi], cfg.quota);

  // 开关型（0/1），不是余额：置 1 表示可用
  var FLAG_KEYS = [
    'CamScanner_RoadMap', 'CamScanner_RoadMap_Excel', 'removead', 'watchad_vip',
    'CamScanner_ImageRestore', 'CamScanner_DirNum', 'CamScanner_Recolor',
    'CamScanner_Pdfword', 'CamScanner_Erase', 'CamScanner_Demoire', 'CamScanner_CertMode',
    'CamScanner_AIImageFilter', 'CamScanner_Intellect_Erase', 'CamScanner_ADD_Watermarks',
    'CamScanner_SharePdf', 'CamScanner_Bills_Verify', 'CamScanner_Toolbox_Watermark',
    'CamScanner_AI_Doc_Image_Multi_Edit'
  ];
  for (var fi = 0; fi < FLAG_KEYS.length; fi++) d[FLAG_KEYS[fi]] = 1;

  // ── 3. 字符串形态写回：原字段是字符串就还它字符串 ──────────────────────
  if (vipAsString && vipHolder) vipHolder[vipKey] = JSON.stringify(vip);

  // ── 4. 输出：清理旧实体头，长度交给引擎重算 ──────────────────────────
  var out = JSON.stringify(root);
  if (out === body) {
    log('no-change');
    $done({});
    return;
  }

  var DROP = {
    'content-length': 1, 'content-encoding': 1, 'transfer-encoding': 1,
    'connection': 1, 'keep-alive': 1, etag: 1, digest: 1, 'content-md5': 1
  };
  var outHeaders = {};
  var src = ($response && $response.headers) || {};
  for (var h in src) {
    if (!Object.prototype.hasOwnProperty.call(src, h)) continue;
    if (DROP[String(h).toLowerCase()]) continue;
    outHeaders[h] = src[h];
  }

  log('ok: node=' + vipKey + ' expiry=' + cfg.expiry + ' quota=' + cfg.quota + ' ' + body.length + '->' + out.length);
  $done({ body: out, headers: outHeaders });
})();
