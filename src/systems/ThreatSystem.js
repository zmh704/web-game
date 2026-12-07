// ============================================================
// ThreatSystem —— 被追赶时的紧张感
//
// ------------------------------------------------------------
// 设计思路（这是整套东西的地基，先讲清楚再写码）
// ------------------------------------------------------------
// "紧张"不是一种画面效果，它是一条曲线：**坏事在逼近，而我不确定能不能躲开**。
// 所以要做的第一件事不是加特效，而是把"逼近"这件事算成一个连续值 threat ∈ [0,1]：
//
//   threat 由「最近一只敌对单位的距离」+「它是否在朝我移动」共同决定。
//   静止守卫的怪不该让人紧张（它只是站在那儿），冲过来的才紧张 ——
//   这个区分比单纯按距离算要准得多，也是"被追"和"旁边有怪"的分水岭。
//
// 有了 threat，就按强度分五层驱动通道，而不是一股脑全开：
//
//   threat     通道                     为什么
//   ------     ----------------------   ----------------------------------------
//   > 0.12     心跳（60→132 BPM）        最本能的一条。频率比音量更能传递紧迫感
//   > 0.22     画面边缘暗角 + 心搏脉动    视野收窄是恐惧的生理反应；脉动必须和心跳同相
//   > 0.40     相机 FOV 58→53 + 低频微抖  视线被"挤窄"，人会自动觉得空间变小了
//   > 0.62     低频 rumble 持续音         身体能"感觉到"而不是"听到"的那层压力
//   > 0.72     HUD 危险边框 + 提示        到这一步必须给明确信息，否则是欺负玩家
//
// 最后一条容易被忽略、但对体验影响最大：**张力需要释放**。
// 甩掉怪物后要有一段急促喘息（1.5 秒）+ 各通道快速回落，
// 玩家才会记住"刚才真险"，而不是"一直在紧张"—— 没有对比就没有张力。
//
// ------------------------------------------------------------
// 面向 5~10 岁儿童的克制（写死在常量里，不要随手调大）
// ------------------------------------------------------------
// · 不做突然的巨响（心跳是渐入的，没有起始爆点）
// · 心跳音量上限 0.22：要能听见家长说话，不能盖过语音
// · 视觉用暗红/紫红，不用血、不用人脸
// · 答题弹窗打开 / 已结算 / 倒计时期间一律不触发
// ============================================================

var THREAT_CFG = {
  // 距离映射：多远开始有感觉，多近算贴脸
  farDist: 12.5,        // [PLACEHOLDER] 超过这个距离 threat 归零
  nearDist: 3.0,        // [PLACEHOLDER] 到贴脸距离 threat 为 1
  // 站立不动的怪只给这么多威胁（它只是"在那儿"，不是在追）
  idleFactor: 0.30,
  // Boss 加成：体型和压迫感都更大
  bossFactor: 1.15,
  // 上升快、下降慢：危险来得快，安全感恢复得慢一点点
  riseRate: 10.0,       // 每秒趋近目标的比例（越大越快）
  fallRate: 3.2,
  // 心跳
  bpmMin: 60,
  bpmMax: 132,
  hbVolMin: 0.05,
  hbVolMax: 0.22,
  // 视觉
  vignetteMax: 0.62,    // 边缘暗角最大不透明度
  fovBase: 58,
  fovDrop: 5,           // 满威胁时收窄 5°
  jitter: 0.013,        // 满威胁时的相机抖动幅度（米）
  // 逃脱后的释放
  breathWindow: 1.6,
  breathThreatReset: 0.34   // 掉到这个值以下就算"甩掉了"
};

var THREAT = {
  value: 0,          // 当前平滑值 0..1
  target: 0,         // 本帧算出来的目标值
  nearestDist: 999,
  nearestName: '',
  nearestChasing: false,
  hbTimer: 0,
  hbPhase: 0,        // 心搏相位（用于画面脉动同步）
  escapedAt: -1,     // 上一次"甩掉"的时刻
  lastBreathAt: -99,
  _fovApplied: -1,
  _dangerClass: false,
  _dom: null,
  _lastVigOp: -1
};

/**
 * 近距下限：不管这只怪动没动，凑到这个距离就已经构成威胁。
 * 这一条是为"怪物站在你面前准备出手"的情形兜底的 ——
 * 纯按"是否接近"判定的话，最危险的那一秒反而是威胁值最低的一秒。
 */
function threatNearFloor(d) {
  if (d <= 2.8) return 0.95;
  if (d <= 4.0) return 0.85;
  if (d <= 5.5) return 0.58;
  return 0;
}

// ------------------------------------------------------------
// 威胁评估：最近一只怪 + 它是否在接近
// ------------------------------------------------------------
function threatEvaluate() {
  if (typeof player === 'undefined' || !player) return 0;
  if (typeof GS === 'undefined' || !GS.running || GS.gameOver || GS.escaped) return 0;
  // 答题弹窗打开时全屏静止，这时候催命只会让人烦躁
  var quiz = document.getElementById('quiz-overlay');
  if (quiz && quiz.style.display === 'flex') return 0;
  // 倒地待救：最危险的状态直接拉满（救援进度条本身已经在压了）
  if (GS.downed) return 1;

  var px = player.position.x, pz = player.position.z;
  var best = 0, bestD = 999, bestName = '', bestChasing = false;

  var lists = [];
  if (typeof monsters !== 'undefined' && monsters) lists.push(monsters);
  if (typeof bosses !== 'undefined' && bosses) lists.push(bosses);
  if (typeof chaserMonster !== 'undefined' && chaserMonster && chaserMonster.parent) lists.push([chaserMonster]);
  if (typeof getImpostorTargets === 'function') {
    // 只有已现形的伪装者才算威胁（没现形的等于给了雷达）
    try {
      var imps = getImpostorTargets(true);
      if (imps && imps.length) lists.push(imps);
    } catch (e) { }
  }

  for (var li = 0; li < lists.length; li++) {
    var arr = lists[li];
    for (var i = 0; i < arr.length; i++) {
      var m = arr[i];
      if (!m || !m.userData || !m.userData.active || !m.parent) continue;
      var dx = m.position.x - px;
      var dz = m.position.z - pz;
      var d = Math.sqrt(dx * dx + dz * dz);
      if (d > THREAT_CFG.farDist) { m.userData._thrPrevD = d; continue; }

      // 基础值：贴脸 1，远到 farDist 归零
      var span = THREAT_CFG.farDist - THREAT_CFG.nearDist;
      var base = 1 - (d - THREAT_CFG.nearDist) / span;
      if (base < 0) base = 0;
      if (base > 1) base = 1;

      // "在接近"判定：和上一帧比距离有没有缩小。
      // 用距离差而不是速度向量，是因为怪物 AI 有绕墙、有硬直、有后退，
      // 距离的变化才是玩家真正感知到的那件事（"它越来越近了"）。
      var prevD = m.userData._thrPrevD;
      var closing = (prevD !== undefined) && ((prevD - d) > 0.001);
      m.userData._thrPrevD = d;

      // 静止的怪：远处只是"在那儿"（不吓人），贴脸时同样吓人。
      // 第一版一律乘 0.3，结果是怪物站在 3 米外准备打你，threat 只有 0.29 ——
      // "它不动 ≠ 我不危险"，所以近处要有下限兜住。
      if (!closing) base = Math.max(base * THREAT_CFG.idleFactor, threatNearFloor(d));
      // 被捆住/硬直中的怪不该继续压人：它现在打不到你
      if (m.userData.boundTimer > 0) base *= 0.4;
      // 远程怪额外加分：它在 8 米外就能打你，"被风筝"比贴脸更让人烦
      if (m.userData.type && m.userData.type.ranged) base *= 1.2;
      if (m.userData.isBoss) base *= THREAT_CFG.bossFactor;
      if (base > 1) base = 1;

      if (base > best) {
        best = base;
        bestD = d;
        bestChasing = !!closing;
        bestName = (m.userData.type && m.userData.type.name) || '';
      }
    }
  }

  // 濒死放大器：同样的距离，残血时体感更危险。
  // 这不是为了"更难"，而是为了让血量这个数字在紧张感里有一份存在感 ——
  // 否则玩家只在血条归零那一刻才意识到"我快死了"。
  if (best > 0 && typeof GS !== 'undefined' && GS.maxHp > 0) {
    var hpPct = (GS.hp || 0) / GS.maxHp;
    if (hpPct < 0.35) {
      best *= (1 + (0.35 - Math.max(0, hpPct)) * 0.9);
      if (best > 1) best = 1;
    }
  }

  THREAT.nearestDist = bestD;
  THREAT.nearestName = bestName;
  THREAT.nearestChasing = bestChasing;
  return best;
}

// ------------------------------------------------------------
// DOM 层（懒创建：第一次需要时才插进页面）
// ------------------------------------------------------------
function threatEnsureDom() {
  if (THREAT._dom) return THREAT._dom;
  var el = document.getElementById('threat-vignette');
  if (!el) {
    el = document.createElement('div');
    el.id = 'threat-vignette';
    document.body.appendChild(el);
  }
  THREAT._dom = el;
  return el;
}

// ------------------------------------------------------------
// 每帧更新
// ------------------------------------------------------------
function updateThreat(delta) {
  if (typeof player === 'undefined' || !player) return;

  THREAT.target = threatEvaluate();

  // 非对称平滑：上升快、下降慢。危险感"来得快、散得慢"更接近真实体感，
  // 但下降也不能太慢，否则甩掉怪之后玩家还在发慌，那是惩罚而不是张力。
  var cur = THREAT.value;
  var rate = (THREAT.target > cur) ? THREAT_CFG.riseRate : THREAT_CFG.fallRate;
  var k = 1 - Math.exp(-rate * delta);
  THREAT.value = cur + (THREAT.target - cur) * k;
  if (THREAT.value < 0.001) THREAT.value = 0;
  var th = THREAT.value;

  // ---------- 心跳 ----------
  // 频率比音量更能传递紧迫感：60 BPM 是"平静"，132 BPM 是"快跑"。
  if (th > 0.12) {
    var bpm = THREAT_CFG.bpmMin + (THREAT_CFG.bpmMax - THREAT_CFG.bpmMin) * th;
    var vol = THREAT_CFG.hbVolMin + (THREAT_CFG.hbVolMax - THREAT_CFG.hbVolMin) * th;
    THREAT.hbTimer -= delta;
    if (THREAT.hbTimer <= 0) {
      if (typeof AudioMgr !== 'undefined' && AudioMgr.playHeartbeat) {
        AudioMgr.playHeartbeat(vol);
      }
      THREAT.hbTimer = 60 / bpm;
      THREAT.hbPhase = 0;
    }
    THREAT.hbPhase += delta * (bpm / 60);
  } else {
    THREAT.hbTimer = 0;
  }

  // ---------- 边缘暗角 + 心搏脉动 ----------
  var dom = threatEnsureDom();
  if (dom) {
    if (th > 0.06) {
      // 脉动必须和心跳同相：听到"咚"的同一瞬间画面也压一下，
      // 两个通道叠在一起才会产生"身体在报警"的错觉。
      var beat = Math.exp(-((THREAT.hbPhase % 1) * 6.5)) * 0.55;  // 每次心搏后快速衰减
      var op = THREAT_CFG.vignetteMax * th * (0.72 + beat * 0.45);
      // 只在变化超过 0.01 时写：opacity 虽然走合成层不触发重排，
      // 但每帧无条件写 style 仍要过一遍样式解析，低端机上白白占主线程。
      if (Math.abs(op - THREAT._lastVigOp) > 0.01) {
        THREAT._lastVigOp = op;
        dom.style.opacity = op.toFixed(3);
      }
    } else {
      dom.style.opacity = '0';
    }
  }

  // ---------- 相机：视野收窄 + 低频微抖 ----------
  if (typeof camera !== 'undefined' && camera) {
    var wantFov = THREAT_CFG.fovBase - THREAT_CFG.fovDrop * th;
    // 只在有明显变化时改，避免每帧 updateProjectionMatrix
    if (Math.abs(wantFov - THREAT._fovApplied) > 0.05) {
      THREAT._fovApplied = wantFov;
      camera.fov = wantFov;
      camera.updateProjectionMatrix();
    }
    if (th > 0.40 && typeof clock !== 'undefined') {
      // 用两个不同频率的正弦叠加：纯随机抖动看起来像画面坏了，
      // 低频正弦叠加更像"手在发抖"。
      var tt = clock.elapsedTime;
      camera.position.x += Math.sin(tt * 13.1) * THREAT_CFG.jitter * th;
      camera.position.y += Math.sin(tt * 17.7) * THREAT_CFG.jitter * 0.62 * th;
    }
  }

  // ---------- 低频 rumble ----------
  if (typeof AudioMgr !== 'undefined' && AudioMgr.setThreatRumble) {
    AudioMgr.setThreatRumble(th > 0.62 ? (th - 0.62) / 0.38 : 0);
  }

  // ---------- HUD 危险状态 ----------
  // 滞回：进入和退出用两个不同阈值。
  // 单阈值时，threat 在 0.72 附近来回抖会让警示条和红边框疯狂闪烁 ——
  // 那不是"紧张"，那是"UI 坏了"。
  var wantDanger = THREAT._dangerClass ? (th > 0.62) : (th > 0.75);
  if (wantDanger !== THREAT._dangerClass) {
    THREAT._dangerClass = wantDanger;
    var hud = document.getElementById('hud');
    if (hud) hud.classList.toggle('threat-danger', wantDanger);
    var alertEl = document.getElementById('threat-alert');
    if (alertEl) alertEl.classList.toggle('on', wantDanger);
  }

  // ---------- 逃脱释放 ----------
  if (th > THREAT_CFG.breathThreatReset) {
    THREAT.escapedAt = -1;
  } else if (THREAT.escapedAt < 0 && THREAT.target < THREAT_CFG.breathThreatReset) {
    // 刚掉到安全线以下
    THREAT.escapedAt = (typeof clock !== 'undefined') ? clock.elapsedTime : 0;
    if (THREAT.lastBreathAt >= 0 && (THREAT.escapedAt - THREAT.lastBreathAt) < 4) {
      // 4 秒内反复进出安全区就不重复喘了，否则听起来像哮喘
    } else {
      THREAT.lastBreathAt = THREAT.escapedAt;
      if (typeof AudioMgr !== 'undefined' && AudioMgr.playBreath) {
        AudioMgr.playBreath(0.16, 1.7);
      }
    }
  }
}

// 供其它系统查询（例如 HUD / 音频 / 调试）
function threatLevel() { return THREAT.value; }

window.THREAT_CFG = THREAT_CFG;
window.THREAT = THREAT;
window.updateThreat = updateThreat;
window.threatLevel = threatLevel;
window.threatEvaluate = threatEvaluate;
