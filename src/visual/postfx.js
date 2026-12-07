// ============================================================
// VX.postfx —— 轻量后处理管线（光晕溢出 Bloom + 暗角）
//
// 为什么需要它：
//   现在所有战斗特效都是「加色混合 + toneMapped:false」的亮片
//   （见 vfx.js / materials.js 的 glow）。加色混合的亮度上限就是 1.0，
//   ACES 色调映射之后它跟普通亮面几乎同亮度 —— 所以截图里挥砍月牙、
//   技能光环都是"灰白平面"，没有光的感觉。
//   真正让发光体像发光体的不是它的颜色，是它「溢出到周围」的那圈光。
//   这件事只能靠后期：先把超阈值亮部抽出来，模糊，再叠回画面。
//
// 为什么是自己写而不是引 EffectComposer：
//   项目是单文件 three.min.js（r152 UMD），没有 examples/jsm，
//   引 Composer 要再拉 6~8 个模块进来。这里需要的只有三步：
//   bright-pass → 两次一维高斯 → 加法合成，一共 120 行 shader 足够。
//
// 性能策略（这是移动端 WebView 游戏，性能是硬约束）：
//   · 场景按全分辨率渲到 RT；光晕在 1/2 边长（=1/4 像素）上算，
//     模糊的 fill-rate 只花全屏的 1/4。
//   · 三档质量：0 关 / 1 低（单轮模糊）/ 2 高（两轮模糊，光晕更大更软）。
//   · 设备判定：软件渲染（SwiftShader）和低端设备直接降到 1 档；
//     URL 参数 ?fx=off|low|high 可强制覆盖，方便排查"是不是特效导致卡"。
//   · 帧率联动由 game-main.adaptResolution 调用 setQuality 完成。
// ============================================================
var VX = window.VX || {};

VX.postfx = (function () {
    var renderer = null;
    var inited = false;

    // 质量档：0 关 / 1 低 / 2 高
    var quality = 2;
    var locked = false;
    var W = 1, H = 1, PR = 1;             // CSS 尺寸与设备像素比
    var rtScene = null, rtA = null, rtB = null;
    var quadScene = null, quadCam = null, quadMesh = null;
    var matBright = null, matBlur = null, matComp = null;
    var useHalfFloat = false;

    // 光晕参数：threshold 是"多亮算发光"，strength 是叠加强度。
    // 阈值定在 0.55：低于它的是被照亮的普通表面（沙地/墙），高于它的是
    // 自发光体（法术、灯、护盾）。定太高特效不亮，定太低整屏发糊。
    var CFG = {
        // 暗部染色：轻微偏蓝紫（在线性空间里，数值要比 sRGB 感觉更小）
        shadowTint: [-0.006, 0.004, 0.028],
        threshold: 0.84,
        knee: 0.10,
        strength: 1.35,
        vignette: 0.34
    };

    var VS = [
        'varying vec2 vUv;',
        'void main() {',
        '  vUv = uv;',
        // PlaneGeometry(2,2) 的顶点已经在裁剪空间 -1..1，直接用，省一次矩阵乘
        '  gl_Position = vec4(position.xy, 0.0, 1.0);',
        '}'
    ].join('\n');

    // 亮部抽取：用「最大通道」而不是亮度加权。
    // 原因是这个游戏的亮部几乎全是被 ACES 压过的暖色（沙地、火光、木色），
    // 亮度加权会把它们的权重压得很低，导致"看着很亮的东西不产生光晕"。
    var FS_BRIGHT = [
        'precision mediump float;',
        'uniform sampler2D tSrc;',
        'uniform float uThreshold;',
        'uniform float uKnee;',
        'varying vec2 vUv;',
        'void main() {',
        '  vec4 c = texture2D(tSrc, vUv);',
        '  float m = max(c.r, max(c.g, c.b));',
        '  float b = smoothstep(uThreshold, uThreshold + uKnee, m);',
        // 乘 alpha：透明区（CSS 天空）不参与光晕，否则天上会飘出一层灰膜
        '  gl_FragColor = vec4(c.rgb * b * c.a, 1.0);',
        '}'
    ].join('\n');

    // 一维高斯：9 tap，权重是标准二项式近似，够软也不糊
    var FS_BLUR = [
        'precision mediump float;',
        'uniform sampler2D tSrc;',
        'uniform vec2 uDir;',
        'varying vec2 vUv;',
        'void main() {',
        '  vec3 s = vec3(0.0);',
        '  s += texture2D(tSrc, vUv + uDir * -4.0).rgb * 0.0162;',
        '  s += texture2D(tSrc, vUv + uDir * -3.0).rgb * 0.0540;',
        '  s += texture2D(tSrc, vUv + uDir * -2.0).rgb * 0.1216;',
        '  s += texture2D(tSrc, vUv + uDir * -1.0).rgb * 0.1946;',
        '  s += texture2D(tSrc, vUv).rgb                  * 0.2270;',
        '  s += texture2D(tSrc, vUv + uDir *  1.0).rgb * 0.1946;',
        '  s += texture2D(tSrc, vUv + uDir *  2.0).rgb * 0.1216;',
        '  s += texture2D(tSrc, vUv + uDir *  3.0).rgb * 0.0540;',
        '  s += texture2D(tSrc, vUv + uDir *  4.0).rgb * 0.0162;',
        '  gl_FragColor = vec4(s, 1.0);',
        '}'
    ].join('\n');

    // 合成：线性场景 + 线性光晕，最后统一编码到 sRGB 交给画布。
    // 必须手写 sRGB 编码：渲染到 RenderTarget 时 three 强制输出线性值
    // （outputColorSpace 只对画布生效），不转的话整屏会明显偏亮发灰。
    var FS_COMP = [
        'precision mediump float;',
        'uniform sampler2D tScene;',
        'uniform sampler2D tBloom;',
        'uniform float uStrength;',
        'uniform float uVignette;',
        'uniform vec3 uShadowTint;',
        'varying vec2 vUv;',
        'vec3 toSRGB(vec3 c) {',
        '  vec3 lo = c * 12.92;',
        '  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(0.41666667)) - 0.055;',
        '  return mix(lo, hi, step(vec3(0.0031308), c));',
        '}',
        'void main() {',
        '  vec4 s = texture2D(tScene, vUv);',
        '  vec3 b = texture2D(tBloom, vUv).rgb;',
        '  vec3 col = s.rgb + b * uStrength;',
        // 暗部偏冷、亮部保持暖 —— "青蓝阴影 / 暖色高光"是夜景最经济的一招：
        // 场景里的地面反照率是暖沙色，被冷月光一照整体变成一层均匀的褐，
        // 完全没有"夜"的感觉。把最暗的那部分往蓝紫推一点，
        // 冷暖分家之后画面立刻有了纵深，也不需要多一盏灯。
        '  float lum = dot(col, vec3(0.299, 0.587, 0.114));',
        '  float shadowMask = 1.0 - smoothstep(0.02, 0.40, lum);',
        '  col += uShadowTint * shadowMask;',
        // 暗角：把注意力收到画面中心。儿童向游戏尤其需要——
        // 视线容易被四周晃动的装饰拉走，暗角是最便宜的"聚焦"手段。
        '  float d = length(vUv - vec2(0.5)) * 1.4142;',
        '  col *= 1.0 - uVignette * smoothstep(0.52, 1.0, d);',
        '  gl_FragColor = vec4(toSRGB(clamp(col, 0.0, 1.0)), s.a);',
        '}'
    ].join('\n');

    function makeRT(w, h) {
        var type = useHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;
        var rt = new THREE.WebGLRenderTarget(Math.max(1, Math.floor(w)), Math.max(1, Math.floor(h)), {
            minFilter: THREE.LinearFilter,
            magFilter: THREE.LinearFilter,
            format: THREE.RGBAFormat,
            type: type,
            depthBuffer: false,
            stencilBuffer: false,
            generateMipmaps: false
        });
        // 存线性值：half float 下精度足够，8bit 回退时暗部会有轻微断层，
        // 但比"整屏偏亮"好得多。
        if (THREE.LinearSRGBColorSpace !== undefined) {
            rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
        }
        return rt;
    }

    function disposeRT(rt) {
        if (rt) { try { rt.dispose(); } catch (e) { } }
    }

    function allocTargets() {
        disposeRT(rtScene); disposeRT(rtA); disposeRT(rtB);
        var w = Math.max(2, Math.floor(W * PR));
        var h = Math.max(2, Math.floor(H * PR));
        // 场景 RT 必须带深度缓冲，否则 3D 内容没有前后关系
        rtScene = new THREE.WebGLRenderTarget(w, h, {
            minFilter: THREE.LinearFilter,
            magFilter: THREE.LinearFilter,
            format: THREE.RGBAFormat,
            type: useHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
            depthBuffer: true,
            stencilBuffer: false,
            generateMipmaps: false
        });
        if (THREE.LinearSRGBColorSpace !== undefined) {
            rtScene.texture.colorSpace = THREE.LinearSRGBColorSpace;
        }
        // 光晕在 1/4 像素上算
        var bw = Math.max(2, Math.floor(w / 4));
        var bh = Math.max(2, Math.floor(h / 4));
        rtA = makeRT(bw, bh);
        rtB = makeRT(bw, bh);
    }

    function buildQuad() {
        quadScene = new THREE.Scene();
        quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
        quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), matBright);
        quadMesh.frustumCulled = false;
        quadScene.add(quadMesh);
    }

    function init(rend) {
        if (inited || !rend) return;
        renderer = rend;

        // half float 检测：WebGL2 下走扩展查询，拿不到就退回 8bit。
        // 8bit 也能跑，只是夜景暗部会有轻度色阶。
        try {
            var isGL2 = renderer.capabilities && renderer.capabilities.isWebGL2;
            useHalfFloat = isGL2 && (!!renderer.extensions.has('EXT_color_buffer_half_float') ||
                !!renderer.extensions.has('EXT_color_buffer_float'));
        } catch (e) {
            useHalfFloat = false;
        }
        console.log('[FX] HDR render target: ' + (useHalfFloat ? 'half-float' : '8bit'));

        matBright = new THREE.ShaderMaterial({
            uniforms: {
                tSrc: { value: null },
                uThreshold: { value: CFG.threshold },
                uKnee: { value: CFG.knee }
            },
            vertexShader: VS, fragmentShader: FS_BRIGHT,
            depthTest: false, depthWrite: false
        });
        matBlur = new THREE.ShaderMaterial({
            uniforms: { tSrc: { value: null }, uDir: { value: new THREE.Vector2(1, 0) } },
            vertexShader: VS, fragmentShader: FS_BLUR,
            depthTest: false, depthWrite: false
        });
        matComp = new THREE.ShaderMaterial({
            uniforms: {
                tScene: { value: null },
                tBloom: { value: null },
                uStrength: { value: CFG.strength },
                uVignette: { value: CFG.vignette },
                uShadowTint: { value: new THREE.Vector3(CFG.shadowTint[0], CFG.shadowTint[1], CFG.shadowTint[2]) }
            },
            vertexShader: VS, fragmentShader: FS_COMP,
            depthTest: false, depthWrite: false
        });

        // 阈值分两种世界：
        //   half float RT 能存 >1 的 HDR 值，特效材质会被推到 1.8 倍亮度
        //   （见 vfx.js 的 VFX_HDR_GAIN），所以阈值卡在 1.0 —— 只有真正
        //   "超过满亮度"的自发光体才产生光晕，被灯照亮的沙地永远不参与。
        //   8bit RT 会把 >1 钳到 1，此时改回低阈值，靠"接近纯白"来识别。
        if (useHalfFloat) { CFG.threshold = 1.0; CFG.knee = 0.40; }
        else { CFG.threshold = 0.84; CFG.knee = 0.12; }
        matBright.uniforms.uThreshold.value = CFG.threshold;
        matBright.uniforms.uKnee.value = CFG.knee;

        buildQuad();
        inited = true;

        W = window.innerWidth; H = window.innerHeight;
        PR = Math.min(window.devicePixelRatio || 1, 2);
        allocTargets();
    }

    function setSize(w, h, pr) {
        W = w; H = h;
        PR = pr === undefined ? Math.min(window.devicePixelRatio || 1, 2) : pr;
        if (inited) allocTargets();
    }

    function setQuality(q) {
        q = Math.max(0, Math.min(2, q | 0));
        if (q === quality) return;
        quality = q;
        console.log('[FX] quality = ' + q);
    }

    // 锁定档位：URL 强制指定（?fx=...）时用，避免帧率监控把测试档位改回去
    function lockQuality(q) {
        quality = Math.max(0, Math.min(2, q | 0));
        locked = true;
        console.log('[FX] quality 锁定为 ' + quality);
    }

    function isLocked() { return locked; }

    function getQuality() { return quality; }

    function fullScreen(material, target) {
        quadMesh.material = material;
        renderer.setRenderTarget(target);
        renderer.render(quadScene, quadCam);
    }

    // 每帧入口。quality=0 时直接走原生渲染，零额外开销。
    function render(scene, camera) {
        if (!inited || quality === 0) {
            renderer.setRenderTarget(null);
            renderer.render(scene, camera);
            return;
        }

        // 1) 场景 → rtScene（全分辨率，含 alpha）
        renderer.setRenderTarget(rtScene);
        renderer.render(scene, camera);

        // 参数每帧同步一次：调参（控制台改 VX.postfx.cfg）立即生效，不用等重启
        matComp.uniforms.uStrength.value = CFG.strength;
        matComp.uniforms.uVignette.value = CFG.vignette;
        if (CFG.shadowTint) matComp.uniforms.uShadowTint.value.set(CFG.shadowTint[0], CFG.shadowTint[1], CFG.shadowTint[2]);
        matBright.uniforms.uThreshold.value = CFG.threshold;
        matBright.uniforms.uKnee.value = CFG.knee;

        // 2) 亮部 → rtA（1/4 像素）
        matBright.uniforms.tSrc.value = rtScene.texture;
        fullScreen(matBright, rtA);

        // 3) 横向模糊 rtA → rtB
        var bw = rtA.width, bh = rtA.height;
        matBlur.uniforms.tSrc.value = rtA.texture;
        matBlur.uniforms.uDir.value.set(1 / bw, 0);
        fullScreen(matBlur, rtB);

        // 4) 纵向模糊 rtB → rtA
        matBlur.uniforms.tSrc.value = rtB.texture;
        matBlur.uniforms.uDir.value.set(0, 1 / bh);
        fullScreen(matBlur, rtA);

        // 5) 高画质再来一轮（步长翻倍）：光晕范围更大，远处的灯/月亮才有"晕"
        if (quality >= 2) {
            matBlur.uniforms.tSrc.value = rtA.texture;
            matBlur.uniforms.uDir.value.set(2 / bw, 0);
            fullScreen(matBlur, rtB);
            matBlur.uniforms.tSrc.value = rtB.texture;
            matBlur.uniforms.uDir.value.set(0, 2 / bh);
            fullScreen(matBlur, rtA);
        }

        // 6) 合成到画布
        matComp.uniforms.tScene.value = rtScene.texture;
        matComp.uniforms.tBloom.value = rtA.texture;
        fullScreen(matComp, null);
    }

    return {
        init: init,
        render: render,
        setSize: setSize,
        setQuality: setQuality,
        getQuality: getQuality,
        lockQuality: lockQuality,
        isLocked: isLocked,
        cfg: CFG
    };
})();

window.VX = VX;
