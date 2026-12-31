/* ══════════════════════════════════════════════════════════════
   소리 엔진 — 아이폰판

   안드로이드판은 이 자리에 네이티브(SemFmPlayer·StreamService)가 있었다.
   아이폰에는 그런 것이 없으니 웹 기술로 같은 창구를 만든다.
   창구 이름과 모양을 그대로 맞춰서, 화면 코드는 한 줄도 안 고친다.

   ── 왜 Web Audio 를 거치나 ──
   아이폰은 audio.volume 을 무시한다. 옆면 버튼으로만 소리가 조절된다.
   그런데 Web Audio 안의 GainNode 는 듣는다. 그래서 소리를 한 번 거쳐 보낸다.
       audio → MediaElementSource → GainNode → 출력

   ── 아이폰의 함정 ──
   사파리가 HLS 를 "자체 경로" 로 재생해 버리면, 소리는 나는데 Web Audio 에는
   빈 소리만 들어온다. 그러면 음량 조절도 안 먹고 바늘도 안 움직인다.
   이를 피하려면 hls.js(MSE) 로 우리가 직접 풀어 먹여야 한다.
   그래서 아래 preferManagedMediaSource 로 hls.js 를 붙든다.

   ★ 통로에 소리가 안 들어온다고 재생을 끊으면 안 된다. 전에 그런 감시 장치를
     뒀다가, 잘 나오던 방송이 몇 초 만에 끊겼다. 아이폰은 손을 댄 직후가 아니면
     새로 틀지 못하게 막으므로 한 번 끊으면 되살릴 수 없다.
     이때 못 쓰는 것은 볼륨 노브뿐이고, 그건 옆면 버튼으로 된다.
   ══════════════════════════════════════════════════════════════ */

var N = (function () {

  var ctx = null, gain = null;
  var audio = null;        // 지금 소리를 내는 element
  var graphed = false;     // 이 element 가 Web Audio 통로에 물려 있나
  var hls = null;
  var vol = 0.55;
  var playing = false, buffering = false, lastError = "";
  var turn = 0;

  function newAudio() {
    var a = new Audio();
    a.crossOrigin = "anonymous";   // 없으면 Web Audio 가 소리를 못 받는다
    a.preload = "none";
    a.volume = vol;                // 안드로이드 크롬 등에서는 이쪽도 듣는다
    return a;
  }

  /* 아이폰은 사용자가 화면을 건드린 뒤에만 소리를 낸다. 그래서 첫 조작 때 만든다. */
  function ensureCtx() {
    if (ctx) return true;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
      gain = ctx.createGain();
      gain.connect(ctx.destination);
      gain.gain.value = vol;
      return true;
    } catch (e) {
      ctx = null;
      return false;
    }
  }

  /*
    통로를 깨운다. 손을 댄 그 순간에 불러야 아이폰이 들어준다.
    깨어난 뒤에 재생해야 하므로 기다리되, 오래 붙잡지는 않는다.
  */
  function wakeCtx() {
    if (!ensureCtx()) return Promise.resolve();
    if (ctx.state === "running") return Promise.resolve();
    var woke;
    try { woke = Promise.resolve(ctx.resume()).catch(function () {}); }
    catch (e) { return Promise.resolve(); }
    return Promise.race([woke, new Promise(function (r) { setTimeout(r, 800); })]);
  }

  /*
    방송사가 주는 주소는 두 가지다.
      ① 그대로 재생할 수 있는 주소 — CBS · EBS · 캐나다 전부
      ② "재생 주소를 알려주는 주소" — KBS · SBS · MBC
    ②는 한 번 받아 안쪽 주소를 꺼낸다. 안쪽 주소는 전부 시한부라
    (KBS CloudFront 서명 · SBS JWT · MBC 자체 토큰) 재생할 때마다 새로 받아야 한다.
  */
  function resolve(url) {
    if (!/kbs\.co\.kr|sbs\.co\.kr|mbc-addr\./.test(url)) return Promise.resolve(url);
    return fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error(r.status);
      return r.text();
    }).then(function (body) {
      if (url.indexOf("kbs.co.kr") !== -1) {
        var d = JSON.parse(body);
        var item = d.channel_item && d.channel_item[0];
        if (!item || !item.service_url) throw new Error("KBS 주소 없음");
        return item.service_url;
      }
      var t = body.trim().split(/\r?\n/)[0].trim();
      if (t.indexOf("http") !== 0) throw new Error("주소 아님");
      return t;
    });
  }

  function canUseHls() {
    if (!window.Hls) return false;
    if (Hls.isSupported()) return true;
    // iOS 17.1+ 는 ManagedMediaSource 가 있다. isSupported 가 머뭇거려도 밀어붙인다.
    return typeof window.ManagedMediaSource !== "undefined";
  }

  function teardown() {
    if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    if (audio) {
      audio.onerror = audio.onended = null;   // 우리가 끊는 것은 고장이 아니다
      try { audio.pause(); } catch (e) {}
      try { audio.removeAttribute("src"); audio.load(); } catch (e) {}
    }
    playing = false; buffering = false;
  }

  /* 실제 재생. */
  function start(real, myTurn, onFail) {
    audio = newAudio();
    graphed = false;

    // 통로가 깨어 있을 때만 물린다. 잠든 통로에 물리면 소리가 아예 안 난다.
    if (ctx && ctx.state === "running") {
      try {
        ctx.createMediaElementSource(audio).connect(gain);
        graphed = true;
      } catch (e) {
        graphed = false;   // 통로에 못 물리면 그냥 element 로 낸다
      }
    }

    function ok() {
      if (myTurn !== turn) return;
      playing = true; buffering = false;
    }

    // 캐나다 방송 절반은 재생목록이 아니라 mp3·aac 가 그대로 흘러나오는 주소다.
    // 그런 것을 hls.js 에 주면 재생목록이 아니라며 죽는다. audio 에 바로 물린다.
    if (real.indexOf(".m3u8") !== -1 && canUseHls()) {
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        preferManagedMediaSource: true   // 사파리 자체 경로로 새지 않게 붙든다
      });
      hls.loadSource(real);
      hls.attachMedia(audio);
      hls.on(Hls.Events.MANIFEST_PARSED, function () {
        audio.play().then(ok).catch(function () { onFail("재생이 막혔다 — 화면을 한 번 눌러주세요"); });
      });
      // 잠깐 막힌 것으로 방송을 끄지 않는다. 몇 번은 이어 붙여 보고, 그래도 안 되면 알린다.
      var retry = 0;
      hls.on(Hls.Events.ERROR, function (_, d) {
        if (!d || !d.fatal || myTurn !== turn) return;
        var listFail = /^manifest/.test(d.details || "");   // 방송 목록부터 못 받았으면 되살릴 것이 없다
        if (!listFail && retry < 5) {
          retry++;
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); audio.play().catch(function () {}); return; }
          if (d.type === Hls.ErrorTypes.NETWORK_ERROR) {
            setTimeout(function () { if (myTurn === turn && hls) hls.startLoad(); }, 700 * retry);
            return;
          }
        }
        onFail("방송 신호가 끊겼다");
      });
    } else {
      audio.onerror = audio.onended = function () { onFail("방송 신호가 끊겼다"); };
      audio.src = real;
      audio.play().then(ok).catch(function () { onFail("재생이 막혔다 — 화면을 한 번 눌러주세요"); });
    }
  }

  return {
    present: true,

    /* ── 전파(AIR) ──
       아이폰은 FM 수신기를 열어주지 않는다. 기기가 없어서가 아니라
       애플이 쓰게 해준 적이 없다. 전부 "없음" 으로 답하면
       화면이 알아서 전원 꺼짐 상태로 남는다. */
    fmReady:  function () { return false; },
    fmAlive:  function () { return false; },
    fmStart:  function () { return false; },
    fmStop:   function () {},
    fmFreq:   function () { return 0; },
    fmTune:   function () {},
    fmSignal: function () { return 0; },
    fmLabel:  function () { return ""; },

    /* 취침 타이머는 뺐다. 화면을 끄면 웹의 시계가 멎어 정작 자야 할 때 안 꺼진다. */
    sleepSet:  function () {},
    sleepLeft: function () { return 0; },

    streamPlay: function (url) {
      lastError = "";
      teardown();
      buffering = true;
      var myTurn = ++turn;

      function failed(msg) {
        if (myTurn !== turn) return;
        lastError = msg || "방송을 열 수 없다";
        playing = false; buffering = false;
      }

      var awake = wakeCtx();    // 손을 댄 이 순간에 깨워야 한다
      resolve(url).then(function (real) {
        return awake.then(function () {
          if (myTurn === turn) start(real, myTurn, failed);
        });
      }).catch(function () { failed("방송 주소를 받아오지 못했다"); });
    },

    streamStop:      function () { turn++; teardown(); },
    streamPlaying:   function () { return playing; },
    streamBuffering: function () { return buffering; },
    streamError:     function () { var e = lastError; lastError = ""; return e; },

    /* ── 소리 크기 ──
       통로에 물려 있으면 GainNode 로(아이폰에서도 듣는다),
       아니면 element 음량으로(아이폰은 무시, 안드로이드는 듣는다). */
    setVolume: function (v) {
      vol = Math.max(0, Math.min(1, v));
      if (gain) gain.gain.value = vol;
      if (audio) { try { audio.volume = vol; } catch (e) {} }
    },
    getVolume: function () { return vol; },

    /* ── SIGNAL STRENGTH 바늘 ──

       인터넷 방송에는 '전파 세기' 라는 것이 없다. 안테나에 들어오는 세기를
       재는 것이 아니라, 연결이 됐거나 안 됐거나 둘 중 하나다.
       그래서 **소리가 나오면 최대, 안 나오면 최소** 로 둔다. 그것이 정직하다.

       전에는 소리 크기를 읽어 흔들었는데, 그건 SIGNAL STRENGTH 가 아니라
       VU 미터다. 게다가 아이폰에서 소리를 못 읽으면 대신 볼륨을 따라가게 해둬서,
       볼륨 노브를 올리면 바늘이 따라 오르는 엉뚱한 모습이 됐다.

       바늘이 툭 튀지는 않는다. 화면 쪽 스프링이 부드럽게 끌고 간다. */
    meterMode: function () {},
    level:     function () { return playing ? 1 : 0; },
    levelLive: function () { return true; }
  };
})();
